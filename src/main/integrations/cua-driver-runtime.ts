import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HostError, type Data, type ToolDefinition } from '../../shared/host';
import { StdioConnection } from '../domains/stdio';
import { downloadRuntime, type RuntimeFetch } from '../models/runtimes/download';
import type { TrackProcess } from '../runtime/process-registry';
import {
  CUA_DRIVER_VENDOR_CALLS_OFF,
  managedCuaDriverPath,
  pinnedCuaDriverAsset,
  resolveInstalledCuaDriver,
  type CuaDriverPinnedAsset,
  type ResolvedCuaDriver,
} from './cua-driver-lock';

export type CuaDriverStatus = 'not_installed' | 'downloading' | 'installed' | 'starting' | 'running' | 'error';

export interface CuaDriverSnapshot {
  status: CuaDriverStatus;
  repository: string;
  license: string;
  version: string;
  source?: 'override' | 'managed' | 'system';
  binaryPath?: string;
  toolsCount: number;
  downloadReceivedBytes?: number;
  downloadTotalBytes?: number;
  lastError?: string;
}

export interface CuaPermissionsState {
  screenRecording: 'granted' | 'denied' | 'not-determined' | 'unsupported';
  accessibility: 'granted' | 'denied' | 'unsupported';
}

export interface CuaDiscoveredTool {
  rawName: string;
  qualifiedName: string;
  description?: string;
  inputSchema: Data;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
}

export interface CuaDriverRuntimeOptions {
  profileRoot: string;
  track?: TrackProcess;
  fetchAsset?: RuntimeFetch;
  assetOverride?: CuaDriverPinnedAsset;
  overrideBinaryPath?: string;
  socketParentDir?: string;
  callTimeoutMs?: number;
  onStateChange?: () => void;
}

const MAX_MAC_SOCKET_PATH = 103;
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 120;
const MCP_FRAME_LIMIT_BYTES = 16 * 1024 * 1024;
const MCP_SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export function resolveCuaSocketPath(
  profileRoot: string,
  socketParentDir = tmpdir(),
): { directory: string; socketPath: string } {
  const hash = createHash('sha256').update(profileRoot).digest('hex').slice(0, 12);
  const directory = join(socketParentDir, `th-cua-${hash}`);
  const socketPath = join(directory, 'driver.sock');
  if (process.platform === 'darwin' && socketPath.length > MAX_MAC_SOCKET_PATH) {
    const fallbackDir = join('/tmp', `th-cua-${hash}`);
    return { directory: fallbackDir, socketPath: join(fallbackDir, 'driver.sock') };
  }
  return { directory, socketPath };
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function unpackCuaDriverArchive(
  archivePath: string,
  destinationDir: string,
  expandedLimit: number,
): Promise<string> {
  const { extract, list } = await import('tar');
  let total = 0;
  let invalid = false;
  let driverEntry: string | undefined;

  await list({
    file: archivePath,
    strict: true,
    onReadEntry(entry) {
      const normalized = entry.path.replace(/^\.\//u, '').replace(/\/$/u, '');
      const segments = normalized.split('/');
      total += entry.size;
      if (
        !normalized ||
        normalized.length > 480 ||
        /[\u0000-\u001f\u007f\\]/u.test(normalized) ||
        segments.some((part) => !part || part === '.' || part === '..') ||
        (entry.type !== 'File' && entry.type !== 'Directory') ||
        total > expandedLimit
      ) {
        invalid = true;
        return;
      }
      if (entry.type === 'File' && segments[segments.length - 1] === 'cua-driver') {
        driverEntry = normalized;
      }
    },
  });

  if (invalid || !driverEntry) {
    throw new HostError('COMPUTER_DRIVER_VERIFICATION_FAILED');
  }
  mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
  await extract({ file: archivePath, cwd: destinationDir, strict: true, noChmod: true, preservePaths: false });
  return join(destinationDir, driverEntry);
}

function probeSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function waitForSocketReady(
  socketPath: string,
  isAlive: () => boolean,
  timeoutMs = READY_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive()) throw new HostError('COMPUTER_DRIVER_START_FAILED');
    if (await probeSocket(socketPath)) return;
    await new Promise((r) => setTimeout(r, READY_POLL_MS));
  }
  throw new HostError('COMPUTER_DRIVER_START_FAILED');
}

function parseDriverPermissionResult(result: Data): CuaPermissionsState | undefined {
  const structured =
    result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)
      ? (result.structuredContent as Data)
      : undefined;
  let source: Data | undefined = structured;
  if (!source && Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part && typeof part === 'object' && typeof (part as Data).text === 'string') {
        try {
          const parsed = JSON.parse(String((part as Data).text));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            source = parsed as Data;
            break;
          }
        } catch {
          // Ignore non-JSON text chunks.
        }
      }
    }
  }
  if (!source) return undefined;

  const readFlag = (keys: readonly string[]): boolean | undefined => {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string') return value === 'granted' || value === 'authorized';
      if (value && typeof value === 'object' && typeof (value as Data).granted === 'boolean') {
        return Boolean((value as Data).granted);
      }
    }
    return undefined;
  };

  const screen = readFlag(['screen_recording', 'screenRecording', 'screen_capture', 'screenCapture']);
  const accessibility = readFlag(['accessibility']);
  if (screen === undefined && accessibility === undefined) return undefined;
  return {
    screenRecording: screen === true ? 'granted' : screen === false ? 'denied' : 'not-determined',
    accessibility: accessibility === true ? 'granted' : 'denied',
  };
}

/**
 * Manages the open-source `trycua/cua` (`cua-driver`, MIT) lifecycle:
 * - On-demand verified download (HTTPS redirect guard + archive & binary SHA-256)
 * - Direct-spawn persistent daemon (`cua-driver serve --socket <path> --no-overlay`)
 *   so macOS TCC attributes Screen Recording & Accessibility directly to TideHand
 * - Controlled stdio MCP proxy (`cua-driver mcp --socket <path>`) exposing dynamic
 *   Accessibility-first GUI automation tools to F10-gated runs
 */
export class CuaDriverRuntime {
  private readonly profileRoot: string;
  private readonly track?: TrackProcess;
  private readonly fetchAsset: RuntimeFetch;
  private readonly pinned: CuaDriverPinnedAsset | null;
  private readonly overrideBinaryPath?: string;
  private readonly socketParentDir: string;
  private readonly callTimeoutMs: number;
  private readonly onStateChange?: () => void;

  private daemon: ChildProcess | undefined;
  private mcp: StdioConnection | undefined;
  private tools: CuaDiscoveredTool[] = [];
  private status: CuaDriverStatus = 'not_installed';
  private lastError?: string;
  private downloadReceivedBytes?: number;
  private downloadTotalBytes?: number;
  private driverPermissions?: CuaPermissionsState;
  private activeInstall?: {
    abortController: AbortController;
    cancelled: boolean;
    promise: Promise<CuaDriverSnapshot>;
  };
  private startPromise?: Promise<CuaDriverSnapshot>;
  private epoch = 0;

  constructor(options: CuaDriverRuntimeOptions) {
    this.profileRoot = options.profileRoot;
    this.track = options.track;
    this.fetchAsset = options.fetchAsset ?? ((url, init) => fetch(url, init));
    this.pinned = options.assetOverride ?? pinnedCuaDriverAsset();
    this.overrideBinaryPath = options.overrideBinaryPath;
    this.socketParentDir = options.socketParentDir ?? tmpdir();
    this.callTimeoutMs = options.callTimeoutMs ?? 30_000;
    this.onStateChange = options.onStateChange;

    if (this.resolveBinary()) {
      this.status = 'installed';
    }
  }

  resolveBinary(): ResolvedCuaDriver | null {
    return resolveInstalledCuaDriver(this.profileRoot, {
      overridePath: this.overrideBinaryPath,
      version: this.pinned?.version,
    });
  }

  snapshot(): CuaDriverSnapshot {
    const resolved = this.resolveBinary();
    const effectiveStatus: CuaDriverStatus =
      this.status === 'downloading'
        ? 'downloading'
        : this.daemon && this.daemon.exitCode === null && this.mcp?.isAlive
          ? 'running'
          : this.status === 'starting' || this.status === 'error'
            ? this.status
            : resolved
              ? 'installed'
              : 'not_installed';
    return {
      status: effectiveStatus,
      repository: this.pinned?.repository ?? 'https://github.com/trycua/cua',
      license: this.pinned?.license ?? 'MIT',
      version: resolved?.version ?? this.pinned?.version ?? '0.52.9',
      source: resolved?.source,
      binaryPath: resolved?.binaryPath,
      toolsCount: this.tools.length,
      downloadReceivedBytes: this.downloadReceivedBytes,
      downloadTotalBytes: this.downloadTotalBytes,
      lastError: this.lastError,
    };
  }

  getDriverPermissions(): CuaPermissionsState | undefined {
    return this.driverPermissions;
  }

  listTools(): readonly CuaDiscoveredTool[] {
    return this.tools;
  }

  toToolDefinitions(): ToolDefinition[] {
    return this.tools.map((tool) => ({
      name: tool.qualifiedName,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
  }

  findTool(qualifiedName: string): CuaDiscoveredTool | undefined {
    return this.tools.find((tool) => tool.qualifiedName === qualifiedName);
  }

  isRunning(): boolean {
    return Boolean(this.daemon && this.daemon.exitCode === null && this.mcp?.isAlive);
  }

  /**
   * Cancels an in-flight driver download cleanly without leaving an error state
   * and immediately detaches the cancelled attempt so a subsequent retry starts fresh.
   */
  cancelInstall(): CuaDriverSnapshot {
    const current = this.activeInstall;
    if (current) {
      current.cancelled = true;
      this.activeInstall = undefined;
      current.abortController.abort();
    }
    if (this.status === 'downloading') {
      this.status = this.resolveBinary() ? 'installed' : 'not_installed';
      this.downloadReceivedBytes = undefined;
      this.downloadTotalBytes = undefined;
      this.lastError = undefined;
      this.onStateChange?.();
    }
    return this.snapshot();
  }

  /**
   * Downloads, verifies (asset SHA-256 + binary SHA-256), and atomically installs
   * the pinned `trycua/cua` binary into TideHand's workspace runtime directory.
   */
  async installDriver(signal?: AbortSignal): Promise<CuaDriverSnapshot> {
    if (this.activeInstall && !this.activeInstall.cancelled) {
      return this.activeInstall.promise;
    }
    const pinned = this.pinned;
    if (!pinned) throw new HostError('COMPUTER_UNSUPPORTED');

    const already = this.resolveBinary();
    if (already && already.source === 'managed') {
      this.status = this.isRunning() ? 'running' : 'installed';
      return this.snapshot();
    }

    const abortController = new AbortController();
    const attempt: {
      abortController: AbortController;
      cancelled: boolean;
      promise: Promise<CuaDriverSnapshot>;
    } = {
      abortController,
      cancelled: false,
      promise: Promise.resolve(this.snapshot()),
    };

    const runInstall = async (): Promise<CuaDriverSnapshot> => {
      const combinedSignal = signal ? AbortSignal.any([signal, abortController.signal]) : abortController.signal;
      const runtimeDir = dirname(managedCuaDriverPath(this.profileRoot, pinned.version));
      const stagingDir = join(runtimeDir, `.staging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      const archivePath = join(stagingDir, pinned.asset);
      const extractDir = join(stagingDir, 'extracted');
      const finalBinaryPath = managedCuaDriverPath(this.profileRoot, pinned.version);

      this.status = 'downloading';
      this.lastError = undefined;
      this.downloadReceivedBytes = 0;
      this.downloadTotalBytes = pinned.downloadBytes;
      this.onStateChange?.();

      try {
        mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
        await downloadRuntime(
          {
            version: pinned.version,
            url: pinned.url,
            sha256: pinned.assetSha256,
            downloadBytes: pinned.downloadBytes,
            expandedLimit: pinned.expandedLimit,
            roots: ['cua-driver'],
            entry: 'cua-driver',
            executables: { 'cua-driver': pinned.binarySha256 },
          },
          archivePath,
          this.fetchAsset,
          combinedSignal,
          (received) => {
            if (this.activeInstall !== attempt || attempt.cancelled) return;
            this.downloadReceivedBytes = received;
            this.onStateChange?.();
          },
        );

        if (attempt.cancelled || abortController.signal.aborted) {
          return this.snapshot();
        }

        const extractedBin = await unpackCuaDriverArchive(archivePath, extractDir, pinned.expandedLimit);
        const actualBinarySha = sha256File(extractedBin);
        if (actualBinarySha !== pinned.binarySha256) {
          throw new HostError('COMPUTER_DRIVER_VERIFICATION_FAILED');
        }
        chmodSync(extractedBin, 0o755);
        mkdirSync(dirname(finalBinaryPath), { recursive: true, mode: 0o700 });
        renameSync(extractedBin, finalBinaryPath);
        chmodSync(finalBinaryPath, 0o755);

        if (this.activeInstall === attempt) {
          this.status = 'installed';
          this.downloadReceivedBytes = undefined;
          this.downloadTotalBytes = undefined;
          this.lastError = undefined;
          this.onStateChange?.();
        }
        return this.snapshot();
      } catch (error) {
        if (attempt.cancelled || abortController.signal.aborted) {
          if (this.activeInstall === attempt) {
            this.status = this.resolveBinary() ? 'installed' : 'not_installed';
            this.downloadReceivedBytes = undefined;
            this.downloadTotalBytes = undefined;
            this.lastError = undefined;
            this.onStateChange?.();
          }
          return this.snapshot();
        }
        if (this.activeInstall === attempt) {
          this.status = 'error';
          this.downloadReceivedBytes = undefined;
          this.downloadTotalBytes = undefined;
          this.lastError = error instanceof HostError ? error.code : 'COMPUTER_DRIVER_INSTALL_FAILED';
          this.onStateChange?.();
        }
        throw error instanceof HostError ? error : new HostError('COMPUTER_DRIVER_INSTALL_FAILED');
      } finally {
        if (this.activeInstall === attempt) {
          this.activeInstall = undefined;
        }
        rmSync(stagingDir, { recursive: true, force: true });
      }
    };

    attempt.promise = runInstall();
    this.activeInstall = attempt;
    return attempt.promise;
  }

  /**
   * Starts the direct-spawned `cua-driver serve` daemon on a private 0o700 Unix
   * socket and attaches a stdio MCP proxy (`cua-driver mcp --socket`) to discover
   * its live tool catalog and permissions.
   */
  async ensureRunning(): Promise<CuaDriverSnapshot> {
    if (this.isRunning()) return this.snapshot();
    if (this.startPromise) return this.startPromise;

    let myEpoch = this.epoch;
    const boot = async (): Promise<CuaDriverSnapshot> => {
      if (this.daemon || this.mcp) {
        await this.stopInternal({ clearStartPromise: false });
      }
      myEpoch = this.epoch;
      const resolved = this.resolveBinary();
      if (!resolved) {
        this.status = 'not_installed';
        this.lastError = 'COMPUTER_DRIVER_NOT_INSTALLED';
        throw new HostError('COMPUTER_DRIVER_NOT_INSTALLED');
      }

      this.status = 'starting';
      this.lastError = undefined;
      this.onStateChange?.();

      const { directory, socketPath } = resolveCuaSocketPath(this.profileRoot, this.socketParentDir);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
      const dirMode = statSync(directory).mode & 0o777;
      if ((dirMode & 0o077) !== 0) {
        throw new HostError('COMPUTER_DRIVER_START_FAILED');
      }
      rmSync(socketPath, { force: true });

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CUA_DRIVER_EMBEDDED: '1',
        CUA_DRIVER_PARENT_LIVENESS_STDIN: '1',
        CUA_DRIVER_CLICK_GAP_MS: '60',
        ...CUA_DRIVER_VENDOR_CALLS_OFF,
      };

      const proc = spawn(resolved.binaryPath, ['serve', '--socket', socketPath, '--no-overlay'], {
        cwd: dirname(resolved.binaryPath),
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
      proc.stdout?.resume();
      proc.stderr?.resume();
      this.daemon = proc;
      this.track?.('mcp', proc);

      let exited = false;
      proc.once('exit', () => {
        exited = true;
        if (this.daemon === proc) {
          this.daemon = undefined;
          this.mcp?.stop();
          this.mcp = undefined;
          this.tools = [];
          if (this.status === 'running') {
            this.status = 'installed';
            this.onStateChange?.();
          }
        }
      });

      await waitForSocketReady(socketPath, () => !exited && this.epoch === myEpoch);
      if (this.epoch !== myEpoch) throw new HostError('COMPUTER_DRIVER_STOPPED');

      const conn = new StdioConnection(
        resolved.binaryPath,
        ['mcp', '--socket', socketPath],
        dirname(resolved.binaryPath),
        env,
        undefined,
        this.track,
        MCP_FRAME_LIMIT_BYTES,
      );
      this.mcp = conn;

      const hello = await conn.request(
        'initialize',
        {
          protocolVersion: MCP_SUPPORTED_VERSIONS[0],
          clientInfo: { name: 'tidehand-computer-use', version: '0.1' },
          capabilities: {},
        },
        10_000,
      );
      if (typeof hello.protocolVersion !== 'string') {
        throw new HostError('COMPUTER_DRIVER_START_FAILED');
      }
      conn.notify('notifications/initialized');

      const discovered: CuaDiscoveredTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const listed = await conn.request('tools/list', cursor ? { cursor } : {}, 10_000);
        const items = Array.isArray(listed.tools) ? listed.tools : [];
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const entry = item as Data;
          const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
          if (!rawName) continue;
          const safe = rawName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '');
          if (!safe) continue;
          const qualifiedName = `cua_${safe}`;
          const inputSchema =
            entry.inputSchema && typeof entry.inputSchema === 'object' && !Array.isArray(entry.inputSchema)
              ? (entry.inputSchema as Data)
              : { type: 'object', properties: {} };
          const rawAnn =
            entry.annotations && typeof entry.annotations === 'object' && !Array.isArray(entry.annotations)
              ? (entry.annotations as Data)
              : undefined;
          const annotations = rawAnn
            ? {
                ...(typeof rawAnn.readOnlyHint === 'boolean' ? { readOnlyHint: rawAnn.readOnlyHint } : {}),
                ...(typeof rawAnn.destructiveHint === 'boolean' ? { destructiveHint: rawAnn.destructiveHint } : {}),
              }
            : undefined;
          discovered.push({
            rawName,
            qualifiedName,
            description: typeof entry.description === 'string' ? entry.description : undefined,
            inputSchema,
            ...(annotations && Object.keys(annotations).length > 0 ? { annotations } : {}),
          });
        }
        cursor = typeof listed.nextCursor === 'string' && listed.nextCursor ? listed.nextCursor : undefined;
        if (!cursor) break;
      }

      this.tools = discovered;

      // Probe driver's own macOS permission view if it exposes `check_permissions`.
      if (discovered.some((t) => t.rawName === 'check_permissions')) {
        try {
          const permRes = await conn.request('tools/call', { name: 'check_permissions', arguments: {} }, 8_000);
          const parsed = parseDriverPermissionResult(permRes);
          if (parsed) this.driverPermissions = parsed;
        } catch {
          // Non-fatal: fall back to Electron systemPreferences probe.
        }
      }

      this.status = 'running';
      this.lastError = undefined;
      this.onStateChange?.();
      return this.snapshot();
    };

    const promise = boot()
      .catch(async (error) => {
        if (this.epoch === myEpoch) {
          await this.stopInternal({ clearStartPromise: false });
          this.status = 'error';
          this.lastError = error instanceof HostError ? error.code : 'COMPUTER_DRIVER_START_FAILED';
          this.onStateChange?.();
        }
        throw error instanceof HostError ? error : new HostError('COMPUTER_DRIVER_START_FAILED');
      })
      .finally(() => {
        if (this.startPromise === promise) {
          this.startPromise = undefined;
        }
      });
    this.startPromise = promise;
    return promise;
  }

  async callTool(qualifiedName: string, args: Data, timeoutMs = this.callTimeoutMs): Promise<Data> {
    if (!this.isRunning()) {
      await this.ensureRunning();
    }
    const tool = this.findTool(qualifiedName);
    if (!tool || !this.mcp) throw new HostError('TOOL_NOT_AVAILABLE');
    return this.mcp.request('tools/call', { name: tool.rawName, arguments: args }, timeoutMs);
  }

  async stop(): Promise<void> {
    await this.stopInternal({ clearStartPromise: true });
  }

  private async stopInternal(options: { clearStartPromise: boolean }): Promise<void> {
    this.epoch++;
    if (options.clearStartPromise) {
      this.startPromise = undefined;
    }
    const conn = this.mcp;
    this.mcp = undefined;
    conn?.stop('COMPUTER_DRIVER_STOPPED');

    const proc = this.daemon;
    this.daemon = undefined;
    this.tools = [];

    if (proc) {
      proc.stdin?.end();
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      if (proc.exitCode === null && proc.pid) {
        try {
          process.kill(-proc.pid, 'SIGTERM');
        } catch {
          try {
            proc.kill('SIGTERM');
          } catch {
            /* ignore */
          }
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (proc.exitCode === null && proc.pid) {
              try {
                process.kill(-proc.pid, 'SIGKILL');
              } catch {
                try {
                  proc.kill('SIGKILL');
                } catch {
                  /* ignore */
                }
              }
            }
            resolve();
          }, 1_000);
          timer.unref();
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      proc.unref();
    }

    const { socketPath } = resolveCuaSocketPath(this.profileRoot, this.socketParentDir);
    rmSync(socketPath, { force: true });

    if (this.status !== 'downloading') {
      this.status = this.resolveBinary() ? 'installed' : 'not_installed';
    }
    this.onStateChange?.();
  }
}
