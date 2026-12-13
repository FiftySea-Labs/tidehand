import { execFile, type ExecFileOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { HostError } from '../../../shared/host';
import { compareSemver, parseSemverString, type ManagedRuntime } from '../../../shared/model-runtimes';
import { assertCodexThreadPermissions, codexThreadPermissions } from '../codex-permissions';
import { type ChildProcesses, limitProcessOutputDrain, processEnv, ProtocolClient, workspace } from '../process';
import type { RuntimeAsset } from './assets';
import { MANAGED_RUNTIME_PROBE_SPECS, MIN_SUPPORTED_RUNTIME_VERSIONS, piRpcArguments } from './probe-specs';

export { MIN_SUPPORTED_RUNTIME_VERSIONS, piRpcArguments };

const execFileAsync = promisify(execFile);
function execute(file: string, args: readonly string[], options: ExecFileOptions & { encoding?: BufferEncoding }) {
  const promise = execFileAsync(file, args, options);
  limitProcessOutputDrain(promise.child);
  return promise;
}
const shellPaths = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];

export async function fileDigest(file: string) {
  const hash = createHash('sha256');
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}

async function regularExecutable(file: string) {
  const info = await lstat(file);
  if (!info.isFile()) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'verify', reason: 'not_regular_file' });
  }
  if (process.platform !== 'win32' && (info.mode & 0o022) !== 0) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'verify', reason: 'unsafe_permissions' });
  }
  await access(file, constants.X_OK);
}

export async function isShebangScript(executable: string): Promise<boolean> {
  const file = await open(executable, 'r');
  try {
    const header = Buffer.alloc(2);
    const { bytesRead } = await file.read(header, 0, 2, 0);
    return bytesRead === 2 && header[0] === 0x23 && header[1] === 0x21;
  } finally {
    await file.close();
  }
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
      if (!stderr.split('\n').includes('TeamIdentifier=' + team)) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'verify', reason: 'team_id_mismatch' });
      }
    }
  }
}

async function verifyCodexLayout(executable: string, asset: RuntimeAsset, strict: boolean) {
  const root = dirname(dirname(executable));
  const required = Object.entries(asset.executables).filter(([path]) => strict || path !== 'bin/codex-exec-server');
  const metadata = JSON.parse(await readFile(join(root, 'codex-package.json'), 'utf8'));
  if (metadata.version !== asset.version || metadata.entrypoint !== asset.entry) {
    throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
  }
  await Promise.all(
    required.map(async ([path, hash]) => {
      const file = join(root, path);
      await regularExecutable(file);
      if ((await fileDigest(file)) !== hash) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
          stage: 'verify',
          reason: 'codex_bundle_hash_mismatch',
        });
      }
    }),
  );
}

export function parseRuntimeVersionOutput(kind: ManagedRuntime, raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const pattern = MANAGED_RUNTIME_PROBE_SPECS[kind].versionPattern;
  if (pattern) {
    const match = trimmed.match(pattern);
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
  const spec = MANAGED_RUNTIME_PROBE_SPECS[kind];
  if (managed) {
    if (!asset) throw new HostError('MODEL_RUNTIME_PLATFORM_UNSUPPORTED');
    await verifyNative(executable, signal, asset.team);
    if (spec.layoutVerification === 'codex_bundle') {
      await verifyCodexLayout(executable, asset, true);
    } else {
      const expectedHash = asset.executables[asset.entry];
      if (expectedHash && (await fileDigest(executable)) !== expectedHash) {
        throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      }
      if (spec.layoutVerification === 'binary_hash_and_assets_dir') {
        const assets = await lstat(join(dirname(executable), 'assets'));
        if (!assets.isDirectory()) throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      }
    }
  } else {
    // Local system binaries are validated by regular executable permissions, native architecture
    // compatibility, minimum supported semver, and live protocol handshake rather than pinned
    // SHA-256 hashes so user-upgraded local CLIs remain accepted across platforms.
    await regularExecutable(executable);
    if (
      process.platform === 'darwin' &&
      (process.arch === 'arm64' || process.arch === 'x64') &&
      !(await isShebangScript(executable))
    ) {
      if (!(await hasMachOArch(executable, process.arch))) throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
    }
  }

  let detectedVersion = asset?.version ?? '';
  await workspace(async (dir) => {
    const profile = join(dir, kind);
    await mkdir(profile, { mode: 0o700 });
    const env = processEnv(dir, executable, spec.buildProbeEnv(profile));
    const cwd = join(dir, 'work');
    const { stdout } = await execute(executable, ['--version'], {
      cwd,
      env,
      signal,
      timeout: spec.versionTimeoutMs,
    });
    const trimmedVersion = stdout.trim();
    const parsedVersion = parseRuntimeVersionOutput(kind, trimmedVersion);
    if (managed && asset) {
      if (!spec.matchManagedVersion(trimmedVersion, parsedVersion, asset.version)) {
        throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      }
      detectedVersion = parsedVersion ?? asset.version;
    } else {
      const cmp = compareSemver(parsedVersion, spec.minSupportedVersion);
      if (!parsedVersion || cmp === undefined || cmp < 0) {
        throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
      }
      detectedVersion = parsedVersion;
    }
    signal.throwIfAborted();
    if (spec.wireProtocol === 'claude_cli') {
      // Verify the binary responds cleanly to `auth status --json` in an isolated config dir
      // without touching user credentials or requiring network access.
      try {
        const { stdout: statusOut } = await execute(executable, spec.buildProbeArgs(profile), {
          cwd,
          env,
          signal,
          timeout: spec.versionTimeoutMs,
        });
        JSON.parse(statusOut.trim() || '{}');
      } catch (err) {
        signal.throwIfAborted();
        const rawOut =
          err && typeof err === 'object' && 'stdout' in err && typeof (err as { stdout?: unknown }).stdout === 'string'
            ? (err as { stdout: string }).stdout.trim()
            : '';
        try {
          if (rawOut) JSON.parse(rawOut);
          else throw err;
        } catch {
          throw new HostError('MODEL_RUNTIME_INCOMPATIBLE');
        }
      }
      signal.throwIfAborted();
      return;
    }
    const args = spec.buildProbeArgs(profile);
    const client = new ProtocolClient(processes.start(executable, args, cwd, env), spec.protocolFraming);
    const abort = () => client.close();
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (spec.wireProtocol === 'codex_app_server') {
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
      } else if (spec.wireProtocol === 'acp') {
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
      [...shellPaths, join(homedir(), '.local', 'bin'), ...inherited.split(delimiter)].filter(
        (path) => isAbsolute(path) && !path.includes('\0'),
      ),
    ),
  ];
}

function inside(parent: string, child: string) {
  const rel = relative(parent, child);
  return (
    Boolean(rel) &&
    !isAbsolute(rel) &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\')
  );
}

export async function localCandidates(
  kind: ManagedRuntime,
  paths: string[],
  arch: string = process.arch,
  homeDirectory: string = homedir(),
  platform: NodeJS.Platform = process.platform,
) {
  const spec = MANAGED_RUNTIME_PROBE_SPECS[kind];
  const candidates = new Set<string>();
  const home = homeDirectory;
  const names =
    platform === 'win32'
      ? spec.binaryNames.flatMap((name) =>
          kind === 'pi' ? [`${name}.exe`, `${name}.cmd`, name] : [`${name}.exe`, name],
        )
      : spec.binaryNames;
  const searchDirs = [...spec.extraSearchDirs(home), ...paths];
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
        const trustedSystemRoots =
          platform === 'win32'
            ? [
                process.env.ProgramFiles,
                process.env['ProgramFiles(x86)'],
                process.env.ProgramData,
                process.env.LOCALAPPDATA,
                process.env.APPDATA,
              ].filter((entry): entry is string => Boolean(entry && isAbsolute(entry)))
            : ['/usr/local', '/opt/homebrew', '/usr/bin', '/bin'];
        if (!underHome && !trustedSystemRoots.some((root) => inside(root, resolved))) continue;
        if (platform !== 'win32') {
          const parent = await stat(dirname(resolved));
          if ((parent.mode & 0o022) !== 0) continue;
        }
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
