import { execFile } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { extract, list } from 'tar';
import { HostError } from '../../../shared/host';
import type { RuntimeAsset } from './assets';

const execute = promisify(execFile);

export function resolveArchiveFormat(asset: Pick<RuntimeAsset, 'archiveFormat' | 'url'>): 'tar.gz' | 'zip' | 'raw' {
  if (asset.archiveFormat) return asset.archiveFormat;
  const cleanUrl = asset.url.split(/[?#]/u)[0]?.toLowerCase() ?? '';
  if (cleanUrl.endsWith('.zip')) return 'zip';
  if (cleanUrl.endsWith('.tar.gz') || cleanUrl.endsWith('.tgz')) return 'tar.gz';
  return 'raw';
}

function validateEntryPath(
  rawPath: string,
  size: number,
  asset: RuntimeAsset,
  seen: Set<string>,
  state: { total: number },
  signal: AbortSignal,
): boolean {
  const path = rawPath.replace(/\/+$/u, '');
  if (!path) return true;
  const segments = path.split('/');
  state.total += size;
  if (
    signal.aborted ||
    path.length > 480 ||
    /[\u0000-\u001f\u007f\\]/u.test(path) ||
    !asset.roots.includes(segments[0]) ||
    segments.some((part) => !part || part === '.' || part === '..') ||
    seen.has(path.toLowerCase()) ||
    seen.size >= 2_000 ||
    state.total > asset.expandedLimit
  ) {
    return false;
  }
  seen.add(path.toLowerCase());
  return true;
}

async function unpackZipRuntime(file: string, destination: string, asset: RuntimeAsset, signal: AbortSignal) {
  const seen = new Set<string>();
  const state = { total: 0 };
  if (process.platform === 'win32') {
    const inspectCmd = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `$z=[System.IO.Compression.ZipFile]::OpenRead(${JSON.stringify(file)});`,
      'try { foreach ($e in $z.Entries) { Write-Output ($e.Length.ToString() + "`t" + $e.FullName) } } finally { $z.Dispose() }',
    ].join(' ');
    const { stdout } = await execute('powershell', ['-NoProfile', '-NonInteractive', '-Command', inspectCmd], {
      signal,
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    for (const line of stdout.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      const tab = line.indexOf('\t');
      if (tab < 0) throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
      const size = Number(line.slice(0, tab));
      const entryPath = line.slice(tab + 1).replace(/\\/gu, '/');
      if (!Number.isFinite(size) || !validateEntryPath(entryPath, size, asset, seen, state, signal)) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
      }
    }
    signal.throwIfAborted();
    if (!seen.has(asset.entry.toLowerCase())) throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
    await execute(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath ${JSON.stringify(file)} -DestinationPath ${JSON.stringify(destination)} -Force`,
      ],
      { signal, timeout: 60_000 },
    );
    signal.throwIfAborted();
    return;
  }

  const { stdout } = await execute('unzip', ['-Z', '-l', '-T', file], {
    signal,
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  for (const line of stdout.split(/\r?\n/u)) {
    const match = line.match(/^[d\-l][rwxstST\-]{9}\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/u);
    if (!match) continue;
    const size = Number(match[1]);
    const entryPath = match[2];
    if (!Number.isFinite(size) || !validateEntryPath(entryPath, size, asset, seen, state, signal)) {
      throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
    }
  }
  signal.throwIfAborted();
  if (!seen.has(asset.entry.toLowerCase())) throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
  await execute('unzip', ['-q', '-o', file, '-d', destination], { signal, timeout: 60_000 });
  signal.throwIfAborted();
}

export async function unpackRuntime(file: string, destination: string, asset: RuntimeAsset, signal: AbortSignal) {
  const format = resolveArchiveFormat(asset);
  if (format === 'raw') {
    const target = join(destination, asset.entry);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(file, target);
    signal.throwIfAborted();
    return;
  }
  if (format === 'zip') {
    await unpackZipRuntime(file, destination, asset, signal);
    return;
  }

  const seen = new Set<string>();
  const state = { total: 0 };
  let invalid = false;
  await list({
    file,
    strict: true,
    onReadEntry(entry) {
      if (
        (entry.type !== 'File' && entry.type !== 'Directory') ||
        !validateEntryPath(entry.path, entry.size, asset, seen, state, signal)
      ) {
        invalid = true;
      }
    },
  });
  signal.throwIfAborted();
  if (invalid || !seen.has(asset.entry.toLowerCase())) throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
  await extract({ file, cwd: destination, strict: true, noChmod: true, preservePaths: false });
  signal.throwIfAborted();
}
