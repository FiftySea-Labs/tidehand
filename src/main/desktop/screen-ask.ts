import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';

export type ScreenAskCaptureResult =
  | {
      status: 'captured';
      name: string;
      mimeType: 'image/png';
      base64: string;
      bytes: number;
    }
  | { status: 'cancelled' }
  | { status: 'unsupported'; platform: NodeJS.Platform }
  | { status: 'error'; reason: string };

export interface ScreenAskExecResult {
  exitCode: number | null;
  stderr?: string;
}

export type ScreenAskExecFn = (file: string, args: readonly string[]) => Promise<ScreenAskExecResult>;

export interface ScreenAskDeps {
  platform?: NodeJS.Platform;
  tempDir?: string;
  createPrivateDir?: (dir: string) => void;
  execCapture?: ScreenAskExecFn;
  readFile?: (path: string) => Buffer;
  fileExists?: (path: string) => boolean;
  fileSize?: (path: string) => number;
  removeFile?: (path: string) => void;
  removeDir?: (dir: string) => void;
  now?: () => number;
  maxBytes?: number;
}

const MACOS_SCREENCAPTURE_BIN = '/usr/sbin/screencapture';
const CAPTURE_TIMEOUT_MS = 120_000;

function defaultExecCapture(file: string, args: readonly string[]): Promise<ScreenAskExecResult> {
  return new Promise((resolve) => {
    execFile(file, [...args], { timeout: CAPTURE_TIMEOUT_MS }, (err, _stdout, stderr) => {
      if (!err) {
        resolve({ exitCode: 0, stderr: typeof stderr === 'string' ? stderr : '' });
        return;
      }
      const code =
        typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : 1;
      resolve({
        exitCode: code,
        stderr: typeof stderr === 'string' && stderr.trim() ? stderr.trim() : err.message,
      });
    });
  });
}

function buildScreenshotFileName(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `screen-ask-${stamp}.png`;
}

/**
 * Captures an interactive region screenshot on macOS via `/usr/sbin/screencapture -i -x <tmpPng>`.
 * - Pressing Esc cancels cleanly (`status: 'cancelled'`) with zero error.
 * - Temp files are unconditionally deleted in `finally`.
 * - Returns `status: 'unsupported'` on non-macOS platforms so callers can offer clipboard paste fallback.
 */
export async function captureInteractiveScreenRegion(deps: ScreenAskDeps = {}): Promise<ScreenAskCaptureResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { status: 'unsupported', platform };
  }

  const tempDir = deps.tempDir ?? tmpdir();
  const privateDir = join(tempDir, `tidehand-screen-ask-${randomUUID()}`);
  const tmpPath = join(privateDir, 'capture.png');
  const createPrivateDir =
    deps.createPrivateDir ??
    ((dir: string) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    });
  const execCapture = deps.execCapture ?? defaultExecCapture;
  const fileExists = deps.fileExists ?? existsSync;
  const fileSize = deps.fileSize ?? ((p: string) => statSync(p).size);
  const readFile = deps.readFile ?? readFileSync;
  const removeFile = deps.removeFile ?? ((p: string) => rmSync(p, { force: true }));
  const removeDir = deps.removeDir ?? ((d: string) => rmSync(d, { recursive: true, force: true }));
  const maxBytes = deps.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const now = deps.now ?? (() => Date.now());

  try {
    createPrivateDir(privateDir);
    const execRes = await execCapture(MACOS_SCREENCAPTURE_BIN, ['-i', '-x', tmpPath]);
    const hasFile = fileExists(tmpPath);
    if (!hasFile) {
      // macOS screencapture exits with code 0 or 1 and writes no file when user hits Esc.
      if (execRes.exitCode === 0 || !execRes.stderr || /cancel/i.test(execRes.stderr)) {
        return { status: 'cancelled' };
      }
      return { status: 'error', reason: execRes.stderr };
    }
    const size = fileSize(tmpPath);
    if (size <= 0) {
      return { status: 'cancelled' };
    }
    if (size > maxBytes) {
      return { status: 'error', reason: 'ATTACHMENT_TOO_LARGE' };
    }
    const bytes = readFile(tmpPath);
    if (bytes.length === 0) {
      return { status: 'cancelled' };
    }
    return {
      status: 'captured',
      name: buildScreenshotFileName(now()),
      mimeType: 'image/png',
      base64: bytes.toString('base64'),
      bytes: bytes.length,
    };
  } catch (err) {
    return { status: 'error', reason: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      removeFile(tmpPath);
    } catch {
      // Best-effort temporary screenshot file cleanup.
    }
    try {
      removeDir(privateDir);
    } catch {
      // Best-effort temporary directory cleanup.
    }
  }
}

/**
 * Re-entrancy guarded Screen Ask controller ensuring overlapping hotkey presses
 * never launch concurrent interactive screenshot sessions.
 */
export function createScreenAskController(deps: ScreenAskDeps = {}) {
  let inFlight = false;
  return {
    isCapturing: () => inFlight,
    async capture(): Promise<ScreenAskCaptureResult | { status: 'busy' }> {
      if (inFlight) return { status: 'busy' };
      inFlight = true;
      try {
        return await captureInteractiveScreenRegion(deps);
      } finally {
        inFlight = false;
      }
    },
  };
}
