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

type EntryValidationError = 'expanded_limit_exceeded' | 'archive_entry_invalid';

function validateEntryPath(
  rawPath: string,
  size: number,
  asset: RuntimeAsset,
  seen: Set<string>,
  state: { total: number },
  signal: AbortSignal,
): EntryValidationError | null {
  const path = rawPath.replace(/\/+$/u, '');
  if (!path) return null;
  const segments = path.split('/');
  state.total += size;
  if (
    signal.aborted ||
    path.length > 480 ||
    /[\u0000-\u001f\u007f\\]/u.test(path) ||
    !asset.roots.includes(segments[0]) ||
    segments.some((part) => !part || part === '.' || part === '..') ||
    seen.has(path.toLowerCase()) ||
    seen.size >= 2_000
  ) {
    return 'archive_entry_invalid';
  }
  if (state.total > asset.expandedLimit) {
    return 'expanded_limit_exceeded';
  }
  seen.add(path.toLowerCase());
  return null;
}

function verificationErrorForValidation(
  reason: EntryValidationError,
  state: { total: number },
  asset: RuntimeAsset,
): HostError {
  if (reason === 'expanded_limit_exceeded') {
    return new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
      stage: 'unpack',
      reason,
      expandedBytes: state.total,
      expandedLimit: asset.expandedLimit,
    });
  }
  return new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
    stage: 'unpack',
    reason,
  });
}

async function unpackZipRuntime(file: string, destination: string, asset: RuntimeAsset, signal: AbortSignal) {
  const seen = new Set<string>();
  const state = { total: 0 };
  if (process.platform === 'win32') {
    // Pass paths strictly via environment variables to avoid PowerShell string interpolation injection.
    const inspectCmd = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      '$z=[System.IO.Compression.ZipFile]::OpenRead($env:TH_ZIP_FILE);',
      'try {',
      '  foreach ($e in $z.Entries) {',
      '    $unixMode = (($e.ExternalAttributes -shr 16) -band 0xF000);',
      '    if ($unixMode -eq 0xA000) { throw "SYMLINK_NOT_ALLOWED" }',
      '    if ($e.FullName -match "[\\r\\n]") { throw "INVALID_ENTRY_NAME" }',
      '    Write-Output ($e.Length.ToString() + "`t" + $e.FullName)',
      '  }',
      '} finally { $z.Dispose() }',
    ].join(' ');
    const { stdout } = await execute('powershell', ['-NoProfile', '-NonInteractive', '-Command', inspectCmd], {
      signal,
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, TH_ZIP_FILE: file },
    });
    for (const line of stdout.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      const tab = line.indexOf('\t');
      if (tab < 0) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'unpack', reason: 'zip_entry_parse_failed' });
      }
      const size = Number(line.slice(0, tab));
      const entryPath = line.slice(tab + 1).replace(/\\/gu, '/');
      if (!Number.isFinite(size)) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'unpack', reason: 'zip_entry_parse_failed' });
      }
      const validationError = validateEntryPath(entryPath, size, asset, seen, state, signal);
      if (validationError) {
        throw verificationErrorForValidation(validationError, state, asset);
      }
    }
    signal.throwIfAborted();
    if (!seen.has(asset.entry.toLowerCase())) {
      throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'unpack', reason: 'archive_entry_missing' });
    }
    await execute(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Expand-Archive -LiteralPath $env:TH_ZIP_FILE -DestinationPath $env:TH_ZIP_DEST -Force',
      ],
      { signal, timeout: 60_000, env: { ...process.env, TH_ZIP_FILE: file, TH_ZIP_DEST: destination } },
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
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith('Archive:') ||
      trimmed.startsWith('Zip file size:') ||
      /^\d+\s+files?,/u.test(trimmed)
    ) {
      continue;
    }
    // Reject symlinks and any unexpected entry mode fail-closed.
    if (trimmed.startsWith('l')) {
      throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'unpack', reason: 'zip_symlink_rejected' });
    }
    const match = trimmed.match(/^[d-][rwxstST-]{9}\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/u);
    if (!match) {
      throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'unpack', reason: 'zip_entry_parse_failed' });
    }
    const size = Number(match[1]);
    const entryPath = match[2];
    if (!Number.isFinite(size)) {
      throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'unpack', reason: 'zip_entry_parse_failed' });
    }
    const validationError = validateEntryPath(entryPath, size, asset, seen, state, signal);
    if (validationError) {
      throw verificationErrorForValidation(validationError, state, asset);
    }
  }
  signal.throwIfAborted();
  if (!seen.has(asset.entry.toLowerCase())) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'unpack', reason: 'archive_entry_missing' });
  }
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
  let failureReason: EntryValidationError | 'tar_entry_type_rejected' | undefined;
  await list({
    file,
    strict: true,
    onReadEntry(entry) {
      if (entry.type !== 'File' && entry.type !== 'Directory') {
        failureReason ??= 'tar_entry_type_rejected';
        return;
      }
      const validationError = validateEntryPath(entry.path, entry.size, asset, seen, state, signal);
      if (validationError) {
        failureReason ??= validationError;
      }
    },
  });
  signal.throwIfAborted();
  if (failureReason) {
    if (failureReason === 'tar_entry_type_rejected') {
      throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'unpack', reason: failureReason });
    }
    throw verificationErrorForValidation(failureReason, state, asset);
  }
  if (!seen.has(asset.entry.toLowerCase())) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'unpack', reason: 'archive_entry_missing' });
  }
  await extract({ file, cwd: destination, strict: true, noChmod: true, preservePaths: false });
  signal.throwIfAborted();
}
