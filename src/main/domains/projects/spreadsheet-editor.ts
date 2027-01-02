/**
 * Main-process `.xlsx` spreadsheet reader & in-place cell/formula editor (`projects-v9`).
 *
 * Keeps all project scope validation, symlink/path-traversal guards, `excludedSubdirs`,
 * `immutableDirs`, bounded-ZIP bomb rejection, `expectedSha256` optimistic concurrency,
 * binary `file-history` snapshots, and atomic mode-preserving disk writes in the main process,
 * while routing 100% of `@betteroffice/xlsx` WASM execution through a 192 MiB heap-capped
 * isolated child process (`spreadsheet-process-client.ts` -> `spreadsheet-worker.ts`).
 */

import { createHash, randomUUID } from 'node:crypto';
import { chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { HostError } from '../../../shared/host';
import type {
  ProjectRecord,
  ProjectSpreadsheetCellReadResult,
  ProjectSpreadsheetCellView,
  ProjectSpreadsheetEditCellResult,
  ProjectSpreadsheetReadOnlyReason,
  ProjectSpreadsheetSheetResult,
} from '../../../shared/projects';
import { BoundedZipError, extractBoundedZip } from '../../policy/bounded-zip';
import {
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { previewSpreadsheetBuffer } from '../office-docs-tools';
import { captureProjectBinaryFileSnapshot } from './file-history';
import { resolveSafeProjectPath } from './files';
import { getDefaultSpreadsheetProcessClient, type SpreadsheetProcessClient } from './spreadsheet-process-client';

export const MAX_SPREADSHEET_EDIT_BYTES = 25 * 1024 * 1024;
export const MAX_SPREADSHEET_CELL_INPUT_CHARS = 32_767;
const MAX_EXCEL_ROW_INDEX = 1_048_575;
const MAX_EXCEL_COL_INDEX = 16_383;
const DEFAULT_LOCAL_MAX_ROWS = 100;
const DEFAULT_LOCAL_MAX_COLS = 26;
const HARD_LOCAL_MAX_ROWS = 250;
const HARD_LOCAL_MAX_COLS = 50;
const MAX_LOCAL_WINDOW_CELLS = 5_000;
const DEFAULT_REMOTE_MAX_ROWS = 80;
const DEFAULT_REMOTE_MAX_COLS = 20;
const HARD_REMOTE_MAX_ROWS = 150;
const HARD_REMOTE_MAX_COLS = 30;
const MAX_REMOTE_WINDOW_CELLS = 2_400;
const MAX_REMOTE_SHEET_UTF8_BYTES = 420_000;
const MAX_XLSX_ZIP_ENTRIES = 2_000;
const MAX_XLSX_ZIP_CD_ENTRIES = 4_000;
const MAX_XLSX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_XLSX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_XLSX_ZIP_COMPRESSION_RATIO = 120;
const MIN_XLSX_ZIP_RATIO_CHECK_BYTES = 128 * 1024;

const fileWriteQueues = new Map<string, Promise<unknown>>();

function sha256Buffer(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isOle2Container(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  );
}

export function serializeForProjectFile<T>(absPath: string, task: () => Promise<T>): Promise<T> {
  const prev = fileWriteQueues.get(absPath) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.catch(() => undefined);
  fileWriteQueues.set(absPath, settled);
  void settled.then(() => {
    if (fileWriteQueues.get(absPath) === settled) {
      fileWriteQueues.delete(absPath);
    }
  });
  return next;
}

export async function replaceFileAtomicallyPreservingMode(
  absPath: string,
  bytes: Uint8Array,
  originalMode: number,
): Promise<void> {
  const tmpPath = join(dirname(absPath), `.${basename(absPath)}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    await writeFile(tmpPath, bytes, { mode: 0o600, flag: 'wx' });
    try {
      await chmod(tmpPath, originalMode & 0o7777);
    } catch {
      // Non-POSIX filesystems ignore chmod.
    }
    await rename(tmpPath, absPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {
      // Best-effort temporary file cleanup.
    });
    throw err;
  }
}

function resolveSpreadsheetTarget(
  project: ProjectRecord,
  rawRelPath: string,
  excludedSubdirs?: readonly string[],
): { realRoot: string; relPath: string; absPath: string; name: string; ext: string } {
  if (
    excludedSubdirs &&
    excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, rawRelPath, excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRelPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath, { mustExist: true });
  if (isPathInExcludedSubdir(realRoot, absPath, excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const name = basename(relPath);
  const ext = extname(name).toLowerCase();
  if (ext !== '.xlsx' && ext !== '.xls') {
    throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Expected an .xlsx or .xls workbook.' });
  }
  return { realRoot, relPath, absPath, name, ext };
}

function resolvePolicyReadOnlyReason(params: {
  realRoot: string;
  absPath: string;
  canWrite: boolean;
  isOwner: boolean;
}): ProjectSpreadsheetReadOnlyReason | undefined {
  if (!params.canWrite) return 'no_write_permission';
  const immutableDirs = readProjectImmutableDirsSync(params.realRoot);
  if (!params.isOwner && isPathInImmutableDir(params.realRoot, params.absPath, immutableDirs).blocked) {
    return 'immutable_dir';
  }
  return undefined;
}

function classifyOpenError(bytes: Uint8Array): ProjectSpreadsheetReadOnlyReason {
  if (isOle2Container(bytes)) return 'encrypted_or_unsupported';
  return 'corrupt_workbook';
}

function isZipBombReason(reason: BoundedZipError['reason']): boolean {
  return (
    reason === 'too_many_entries' ||
    reason === 'entry_too_large' ||
    reason === 'expanded_size_exceeded' ||
    reason === 'compression_ratio_exceeded' ||
    reason === 'size_mismatch'
  );
}

/**
 * Validates an `.xlsx` ZIP container via Central Directory & bounded inflation BEFORE passing
 * untrusted bytes to the isolated WASM worker, blocking ZIP bombs (entry floods, huge uncompressed
 * sizes, extreme compression ratios, spoofed header sizes, path traversal, and symlink entries).
 */
function assertSafeXlsxZipContainer(
  bytes: Uint8Array,
): { ok: true } | { ok: false; reason: ProjectSpreadsheetReadOnlyReason; isBomb: boolean; message: string } {
  try {
    extractBoundedZip(bytes, {
      maxEntries: MAX_XLSX_ZIP_ENTRIES,
      maxTotalCdEntries: MAX_XLSX_ZIP_CD_ENTRIES,
      maxEntryBytes: MAX_XLSX_ZIP_ENTRY_BYTES,
      maxTotalBytes: MAX_XLSX_ZIP_TOTAL_BYTES,
      maxCompressionRatio: MAX_XLSX_ZIP_COMPRESSION_RATIO,
      minRatioCheckBytes: MIN_XLSX_ZIP_RATIO_CHECK_BYTES,
      checkUnselectedLimits: true,
      rejectUnsafePaths: true,
      rejectSymlinks: true,
    });
    return { ok: true };
  } catch (err) {
    if (err instanceof BoundedZipError) {
      const bomb = isZipBombReason(err.reason);
      return {
        ok: false,
        isBomb: bomb,
        reason: bomb ? 'too_large' : classifyOpenError(bytes),
        message: err.message,
      };
    }
    return {
      ok: false,
      isBomb: false,
      reason: classifyOpenError(bytes),
      message: 'Workbook archive is corrupt or unsupported.',
    };
  }
}

function validateCellCoords(row: number, col: number): { row: number; col: number } {
  if (!Number.isInteger(row) || row < 0 || row > MAX_EXCEL_ROW_INDEX) {
    throw new HostError('INVALID_FIELD', { field: 'row', reason: 'Row index out of bounds.' });
  }
  if (!Number.isInteger(col) || col < 0 || col > MAX_EXCEL_COL_INDEX) {
    throw new HostError('INVALID_FIELD', { field: 'col', reason: 'Column index out of bounds.' });
  }
  return { row, col };
}

function buildReadOnlyEmptySheet(params: {
  target: { relPath: string; name: string; ext: string };
  bytes: number;
  sha256: string;
  reason: ProjectSpreadsheetReadOnlyReason;
  rowOffset?: number;
  colOffset?: number;
}): ProjectSpreadsheetSheetResult {
  return {
    relPath: params.target.relPath,
    name: params.target.name,
    ext: params.target.ext,
    bytes: params.bytes,
    sha256: params.sha256,
    sheetNames: [],
    activeSheetIndex: 0,
    activeSheetName: '',
    rowCount: 0,
    colCount: 0,
    ...(params.rowOffset !== undefined ? { rowOffset: params.rowOffset } : {}),
    ...(params.colOffset !== undefined ? { colOffset: params.colOffset } : {}),
    truncatedRows: false,
    truncatedCols: false,
    rows: [],
    editable: false,
    readOnlyReason: params.reason,
  };
}

function trimRowsForRemoteBudget(
  result: ProjectSpreadsheetSheetResult,
  isRemote: boolean,
): ProjectSpreadsheetSheetResult {
  if (!isRemote) return result;
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_REMOTE_SHEET_UTF8_BYTES) {
    return result;
  }
  const rows = [...result.rows];
  while (
    rows.length > 1 &&
    Buffer.byteLength(JSON.stringify({ ...result, rows }), 'utf8') > MAX_REMOTE_SHEET_UTF8_BYTES
  ) {
    rows.pop();
  }
  return {
    ...result,
    rows,
    truncatedRows: true,
  };
}

export async function readProjectSpreadsheetSheet(
  project: ProjectRecord,
  params: {
    relPath: string;
    sheetIndex?: number;
    maxRows?: number;
    maxCols?: number;
    rowOffset?: number;
    colOffset?: number;
    isRemote?: boolean;
    isOwner?: boolean;
    canWrite?: boolean;
    excludedSubdirs?: readonly string[];
    workerClient?: SpreadsheetProcessClient;
  },
): Promise<ProjectSpreadsheetSheetResult> {
  const target = resolveSpreadsheetTarget(project, params.relPath, params.excludedSubdirs);
  const st = await stat(target.absPath);
  if (!st.isFile()) {
    throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Path is not a file.' });
  }

  const isRemote = params.isRemote === true;
  const policyReason = resolvePolicyReadOnlyReason({
    realRoot: target.realRoot,
    absPath: target.absPath,
    canWrite: params.canWrite !== false,
    isOwner: params.isOwner === true,
  });

  if (st.size > MAX_SPREADSHEET_EDIT_BYTES) {
    return buildReadOnlyEmptySheet({ target, bytes: st.size, sha256: '', reason: 'too_large' });
  }

  const rawBytes = new Uint8Array(await readFile(target.absPath));
  const sha256 = sha256Buffer(rawBytes);

  if (target.ext === '.xls') {
    let legacy: ReturnType<typeof previewSpreadsheetBuffer> | undefined;
    try {
      legacy = previewSpreadsheetBuffer(Buffer.from(rawBytes), '.xls');
    } catch {
      // Binary OLE2 .xls workbooks cannot be parsed by OOXML preview; fall back to read-only notice.
      legacy = undefined;
    }
    const rows: ProjectSpreadsheetCellView[][] = (legacy?.rows ?? []).map((r) =>
      r.map((cell) => ({ v: String(cell ?? '') })),
    );
    const sheetNames = legacy?.sheets ?? [];
    return trimRowsForRemoteBudget(
      {
        relPath: target.relPath,
        name: target.name,
        ext: target.ext,
        bytes: st.size,
        sha256,
        sheetNames,
        activeSheetIndex: 0,
        activeSheetName: legacy?.activeSheet ?? sheetNames[0] ?? '',
        rowCount: legacy?.totalRows ?? rows.length,
        colCount: rows.reduce((max, r) => Math.max(max, r.length), 0),
        truncatedRows: Boolean(legacy?.truncated),
        truncatedCols: false,
        rows,
        editable: false,
        readOnlyReason: 'legacy_xls',
      },
      isRemote,
    );
  }

  const maxRowsCap = isRemote ? HARD_REMOTE_MAX_ROWS : HARD_LOCAL_MAX_ROWS;
  const maxColsCap = isRemote ? HARD_REMOTE_MAX_COLS : HARD_LOCAL_MAX_COLS;
  const maxWindowCells = isRemote ? MAX_REMOTE_WINDOW_CELLS : MAX_LOCAL_WINDOW_CELLS;
  const requestedMaxRows =
    typeof params.maxRows === 'number' && Number.isFinite(params.maxRows) && params.maxRows >= 1
      ? Math.min(maxRowsCap, Math.floor(params.maxRows))
      : isRemote
        ? DEFAULT_REMOTE_MAX_ROWS
        : DEFAULT_LOCAL_MAX_ROWS;
  const requestedMaxCols =
    typeof params.maxCols === 'number' && Number.isFinite(params.maxCols) && params.maxCols >= 1
      ? Math.min(maxColsCap, Math.floor(params.maxCols))
      : isRemote
        ? DEFAULT_REMOTE_MAX_COLS
        : DEFAULT_LOCAL_MAX_COLS;
  const rowOffset =
    typeof params.rowOffset === 'number' && Number.isInteger(params.rowOffset) && params.rowOffset >= 0
      ? Math.min(MAX_EXCEL_ROW_INDEX, params.rowOffset)
      : 0;
  const colOffset =
    typeof params.colOffset === 'number' && Number.isInteger(params.colOffset) && params.colOffset >= 0
      ? Math.min(MAX_EXCEL_COL_INDEX, params.colOffset)
      : 0;

  const zipCheck = assertSafeXlsxZipContainer(rawBytes);
  if (!zipCheck.ok) {
    return buildReadOnlyEmptySheet({
      target,
      bytes: st.size,
      sha256,
      reason: zipCheck.reason,
      rowOffset,
      colOffset,
    });
  }

  const editable = policyReason === undefined;
  const client = params.workerClient ?? getDefaultSpreadsheetProcessClient();
  const workerRes = await client.request({
    op: 'readSheet',
    bytes: rawBytes,
    params: {
      sheetIndex: params.sheetIndex,
      requestedMaxRows,
      requestedMaxCols,
      maxWindowCells,
      rowOffset,
      colOffset,
      editable,
    },
  });

  if (workerRes.result.status !== 'ok') {
    const reason =
      workerRes.result.status === 'engine_load_failed'
        ? 'encrypted_or_unsupported'
        : workerRes.result.status === 'open_failed'
          ? classifyOpenError(rawBytes)
          : 'corrupt_workbook';
    return buildReadOnlyEmptySheet({ target, bytes: st.size, sha256, reason });
  }

  const { sheetNames, activeSheetIndex, activeSheetName, rowCount, colCount, truncatedRows, truncatedCols, rows } =
    workerRes.result;

  return trimRowsForRemoteBudget(
    {
      relPath: target.relPath,
      name: target.name,
      ext: target.ext,
      bytes: st.size,
      sha256,
      sheetNames,
      activeSheetIndex,
      activeSheetName,
      rowCount,
      colCount,
      rowOffset,
      colOffset,
      truncatedRows,
      truncatedCols,
      rows,
      editable,
      ...(policyReason ? { readOnlyReason: policyReason } : {}),
    },
    isRemote,
  );
}

export async function readProjectSpreadsheetCell(
  project: ProjectRecord,
  params: {
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    isOwner?: boolean;
    canWrite?: boolean;
    excludedSubdirs?: readonly string[];
    workerClient?: SpreadsheetProcessClient;
  },
): Promise<ProjectSpreadsheetCellReadResult> {
  const target = resolveSpreadsheetTarget(project, params.relPath, params.excludedSubdirs);
  const { row, col } = validateCellCoords(params.row, params.col);
  const st = await stat(target.absPath);
  if (!st.isFile()) {
    throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Path is not a file.' });
  }
  if (st.size > MAX_SPREADSHEET_EDIT_BYTES) {
    throw new HostError('FILE_TOO_LARGE', {
      relPath: target.relPath,
      bytes: st.size,
      maxBytes: MAX_SPREADSHEET_EDIT_BYTES,
    });
  }
  if (target.ext !== '.xlsx') {
    throw new HostError('FILE_NOT_EDITABLE', {
      relPath: target.relPath,
      reason: 'Legacy .xls workbooks are read-only.',
    });
  }

  const policyReason = resolvePolicyReadOnlyReason({
    realRoot: target.realRoot,
    absPath: target.absPath,
    canWrite: params.canWrite !== false,
    isOwner: params.isOwner === true,
  });

  return serializeForProjectFile(target.absPath, async () => {
    const rawBytes = new Uint8Array(await readFile(target.absPath));
    const sha256 = sha256Buffer(rawBytes);
    const zipCheck = assertSafeXlsxZipContainer(rawBytes);
    if (!zipCheck.ok) {
      if (zipCheck.isBomb) {
        throw new HostError('FILE_TOO_LARGE', {
          relPath: target.relPath,
          reason: zipCheck.message,
        });
      }
      throw new HostError('FILE_NOT_EDITABLE', {
        relPath: target.relPath,
        reason: zipCheck.message,
      });
    }

    const client = params.workerClient ?? getDefaultSpreadsheetProcessClient();
    const workerRes = await client.request({
      op: 'readCell',
      bytes: rawBytes,
      params: { sheetIndex: params.sheetIndex, row, col },
    });

    if (workerRes.result.status !== 'ok') {
      if (workerRes.result.status === 'invalid_sheet_index') {
        throw new HostError('INVALID_FIELD', { field: 'sheetIndex', reason: 'Sheet index out of bounds.' });
      }
      throw new HostError('FILE_NOT_EDITABLE', {
        relPath: target.relPath,
        reason: 'Workbook is encrypted, corrupt, or unsupported.',
      });
    }

    const { sheetName, cell } = workerRes.result;
    return {
      relPath: target.relPath,
      sheetIndex: params.sheetIndex,
      sheetName,
      row,
      col,
      a1: cell.a1,
      input: cell.input,
      displayText: cell.displayText,
      isFormula: cell.isFormula,
      sha256,
      editable: policyReason === undefined,
      ...(policyReason ? { readOnlyReason: policyReason } : {}),
    };
  });
}

export async function editProjectSpreadsheetCell(
  project: ProjectRecord,
  params: {
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string;
    expectedSha256?: string;
    isRemote?: boolean;
    isOwner?: boolean;
    canWrite?: boolean;
    excludedSubdirs?: readonly string[];
    dataRoot?: string;
    nowMs?: number;
    onBeforeDiskWrite?: (relPath: string) => void;
    workerClient?: SpreadsheetProcessClient;
  },
): Promise<ProjectSpreadsheetEditCellResult> {
  const target = resolveSpreadsheetTarget(project, params.relPath, params.excludedSubdirs);
  const { row, col } = validateCellCoords(params.row, params.col);

  if (params.canWrite === false) {
    throw new HostError('FORBIDDEN', {
      reason: 'Project collaborate permission is required to edit spreadsheets.',
    });
  }
  if (target.ext !== '.xlsx') {
    throw new HostError('FILE_NOT_EDITABLE', {
      relPath: target.relPath,
      reason: 'Only modern .xlsx workbooks support in-place cell editing.',
    });
  }
  if (typeof params.input !== 'string' || params.input.length > MAX_SPREADSHEET_CELL_INPUT_CHARS) {
    throw new HostError('INVALID_FIELD', {
      field: 'input',
      reason: `Cell input must be a string up to ${MAX_SPREADSHEET_CELL_INPUT_CHARS} characters.`,
    });
  }
  if (params.isRemote && !params.expectedSha256?.trim()) {
    throw new HostError('INVALID_FIELD', {
      field: 'expectedSha256',
      reason: 'Remote spreadsheet edits require a non-empty expectedSha256.',
    });
  }

  const immutableDirs = readProjectImmutableDirsSync(target.realRoot);
  if (!params.isOwner && isPathInImmutableDir(target.realRoot, target.absPath, immutableDirs).blocked) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', {
      relPath: target.relPath,
      reason: 'Files inside protected source directories cannot be modified by non-owner collaborators.',
    });
  }

  return serializeForProjectFile(target.absPath, async () => {
    const st = await stat(target.absPath);
    if (!st.isFile()) {
      throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Path is not a file.' });
    }
    if (st.size > MAX_SPREADSHEET_EDIT_BYTES) {
      throw new HostError('FILE_TOO_LARGE', {
        relPath: target.relPath,
        bytes: st.size,
        maxBytes: MAX_SPREADSHEET_EDIT_BYTES,
      });
    }

    const beforeBytes = new Uint8Array(await readFile(target.absPath));
    const currentSha256 = sha256Buffer(beforeBytes);
    if (params.expectedSha256 !== undefined && params.expectedSha256 !== currentSha256) {
      throw new HostError('FILE_CONFLICT', {
        relPath: target.relPath,
        diskSha256: currentSha256,
      });
    }

    const zipCheck = assertSafeXlsxZipContainer(beforeBytes);
    if (!zipCheck.ok) {
      if (zipCheck.isBomb) {
        throw new HostError('FILE_TOO_LARGE', {
          relPath: target.relPath,
          reason: zipCheck.message,
        });
      }
      throw new HostError('FILE_NOT_EDITABLE', {
        relPath: target.relPath,
        reason: zipCheck.message,
      });
    }

    const client = params.workerClient ?? getDefaultSpreadsheetProcessClient();
    const workerRes = await client.request({
      op: 'editCell',
      bytes: beforeBytes,
      params: {
        sheetIndex: params.sheetIndex,
        row,
        col,
        input: params.input,
      },
    });

    if (workerRes.result.status !== 'ok') {
      if (workerRes.result.status === 'invalid_sheet_index') {
        throw new HostError('INVALID_FIELD', { field: 'sheetIndex', reason: 'Sheet index out of bounds.' });
      }
      if (workerRes.result.status === 'edit_failed' || workerRes.result.status === 'save_failed') {
        throw new HostError('FILE_NOT_EDITABLE', {
          relPath: target.relPath,
          reason: workerRes.result.reason,
        });
      }
      throw new HostError('FILE_NOT_EDITABLE', {
        relPath: target.relPath,
        reason: 'Workbook is encrypted, corrupt, or unsupported.',
      });
    }

    const { sheetName, updatedCell } = workerRes.result;
    if (!workerRes.result.applied) {
      return {
        relPath: target.relPath,
        sheetIndex: params.sheetIndex,
        sheetName,
        row,
        col,
        a1: updatedCell.a1,
        applied: false,
        input: updatedCell.input,
        displayText: updatedCell.displayText,
        isFormula: updatedCell.isFormula,
        recalculated: [],
        sha256: currentSha256,
        bytes: beforeBytes.byteLength,
      };
    }

    const { afterBytes, recalculated } = workerRes.result;
    const snapshot = captureProjectBinaryFileSnapshot({
      dataRoot: params.dataRoot,
      project,
      relPath: target.relPath,
      beforeBytes,
      afterBytes,
      source: params.isRemote ? 'mobile' : 'desktop',
      summary: `${sheetName}!${updatedCell.a1}`,
      nowMs: params.nowMs,
    });

    params.onBeforeDiskWrite?.(target.relPath);
    await replaceFileAtomicallyPreservingMode(target.absPath, afterBytes, st.mode);
    const nextSha256 = sha256Buffer(afterBytes);

    return {
      relPath: target.relPath,
      sheetIndex: params.sheetIndex,
      sheetName,
      row,
      col,
      a1: updatedCell.a1,
      applied: true,
      input: updatedCell.input,
      displayText: updatedCell.displayText,
      isFormula: updatedCell.isFormula,
      recalculated,
      sha256: nextSha256,
      bytes: afterBytes.byteLength,
      ...(snapshot ? { snapshotId: snapshot.id } : {}),
    };
  });
}
