/**
 * Main-process WASM `.xlsx` spreadsheet reader & in-place cell/formula editor (`projects-v9`).
 *
 * Uses `@betteroffice/xlsx` (Apache-2.0, Rust/WASM) exclusively inside the Node main process
 * so Electron renderer CSP never requires `wasm-unsafe-eval` and mobile needs zero native deps.
 * Preserves untouched worksheets, styles, number formats, column widths, and charts on save,
 * recalculates transitive intra-sheet and cross-sheet dependent formulas, guards concurrent
 * mutations with a per-file serial write queue, records host-local binary `file-history`
 * snapshots before writing, and replaces workbooks atomically while preserving file mode.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join } from 'node:path';
import type { WorkbookHandle } from '@betteroffice/xlsx';
import { HostError } from '../../../shared/host';
import type {
  ProjectRecord,
  ProjectSpreadsheetCellReadResult,
  ProjectSpreadsheetCellView,
  ProjectSpreadsheetEditCellResult,
  ProjectSpreadsheetReadOnlyReason,
  ProjectSpreadsheetRecalculatedCell,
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
const MAX_RECALCULATED_RETURNED = 500;
const MIN_DISPLAY_ROWS = 20;
const MIN_DISPLAY_COLS = 8;
const MAX_XLSX_ZIP_ENTRIES = 2_000;
const MAX_XLSX_ZIP_CD_ENTRIES = 4_000;
const MAX_XLSX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_XLSX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_XLSX_ZIP_COMPRESSION_RATIO = 120;
const MIN_XLSX_ZIP_RATIO_CHECK_BYTES = 128 * 1024;

type BetterOfficeModule = typeof import('@betteroffice/xlsx');

let engineModulePromise: Promise<BetterOfficeModule> | null = null;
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

export function columnIndexToLetters(col: number): string {
  let n = col + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters || 'A';
}

export function cellCoordsToA1(row: number, col: number): string {
  return `${columnIndexToLetters(col)}${row + 1}`;
}

export function parseA1Coords(rawA1: string): { row: number; col: number; a1: string } | null {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(rawA1.trim());
  if (!match?.[1] || !match[2]) return null;
  const colLetters = match[1].toUpperCase();
  let colNum = 0;
  for (let i = 0; i < colLetters.length; i++) {
    colNum = colNum * 26 + (colLetters.charCodeAt(i) - 64);
  }
  const col = colNum - 1;
  const row = Number(match[2]) - 1;
  if (!Number.isInteger(row) || row < 0 || row > MAX_EXCEL_ROW_INDEX) return null;
  if (!Number.isInteger(col) || col < 0 || col > MAX_EXCEL_COL_INDEX) return null;
  return { row, col, a1: `${colLetters}${row + 1}` };
}

function parseQualifiedChangedRef(
  rawRef: string,
  defaultSheetIndex: number,
  sheetNames: readonly string[],
): { sheetIndex: number; sheetName: string; row: number; col: number; a1: string } | null {
  const trimmed = rawRef.trim();
  if (!trimmed) return null;
  const bangIdx = trimmed.lastIndexOf('!');
  let sheetIndex = defaultSheetIndex;
  let cellPart = trimmed;
  if (bangIdx >= 0) {
    let rawSheet = trimmed.slice(0, bangIdx).trim();
    cellPart = trimmed.slice(bangIdx + 1).trim();
    if (rawSheet.startsWith("'") && rawSheet.endsWith("'") && rawSheet.length >= 2) {
      rawSheet = rawSheet.slice(1, -1).replace(/''/g, "'");
    }
    const foundIdx = sheetNames.indexOf(rawSheet);
    if (foundIdx < 0) return null;
    sheetIndex = foundIdx;
  }
  const coords = parseA1Coords(cellPart);
  if (!coords) return null;
  const sheetName = sheetNames[sheetIndex];
  if (!sheetName) return null;
  return { sheetIndex, sheetName, ...coords };
}

async function loadSpreadsheetEngine(): Promise<BetterOfficeModule> {
  if (!engineModulePromise) {
    engineModulePromise = (async () => {
      const mod = await import('@betteroffice/xlsx');
      let wasmBytes: Uint8Array | undefined;
      try {
        const anchor = typeof __filename === 'string' && __filename ? __filename : join(process.cwd(), 'package.json');
        const req = createRequire(anchor);
        const entryPath = req.resolve('@betteroffice/xlsx');
        const rawWasmPath = join(dirname(entryPath), 'generated', 'xlsx_wasm_lean_bg.wasm');
        const unpackedWasmPath =
          rawWasmPath.includes('app.asar') && !rawWasmPath.includes('app.asar.unpacked')
            ? rawWasmPath.replace(/app\.asar(?=[/\\])/, 'app.asar.unpacked')
            : rawWasmPath;
        const wasmPath = existsSync(unpackedWasmPath) ? unpackedWasmPath : rawWasmPath;
        if (existsSync(wasmPath)) {
          wasmBytes = readFileSync(wasmPath);
        }
      } catch {
        // Fall back to @betteroffice/xlsx default Node WASM loader.
      }
      await mod.initWasm(wasmBytes, { png: false });
      return mod;
    })().catch((err) => {
      engineModulePromise = null;
      throw err;
    });
  }
  return engineModulePromise;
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
 * untrusted bytes to WASM, blocking ZIP bombs (entry floods, huge uncompressed sizes, extreme
 * compression ratios, spoofed header sizes, path traversal, and symlink entries).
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

function readSingleCellFromWorkbook(
  workbook: WorkbookHandle,
  sheetIndex: number,
  sheetId: string,
  row: number,
  col: number,
): { a1: string; input: string; displayText: string; isFormula: boolean } {
  const a1 = cellCoordsToA1(row, col);
  const cellEdit = workbook.cell(sheetIndex, row, col);
  let displayText = cellEdit.isFormula ? '' : cellEdit.input;
  let isFormula = cellEdit.isFormula;
  try {
    const readRes = workbook.readCells({
      ranges: [{ sheetId, range: { kind: 'a1', a1 } }],
      include: ['input'],
    });
    const first = readRes.ok ? readRes.ranges[0]?.cells[0]?.[0] : undefined;
    if (first) {
      displayText = first.displayText ?? '';
      isFormula = first.formula !== null;
    }
  } catch {
    // Keep cellEdit fallback when range read is unavailable.
  }
  return {
    a1: cellEdit.a1 || a1,
    input: cellEdit.input ?? '',
    displayText,
    isFormula,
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
    return {
      relPath: target.relPath,
      name: target.name,
      ext: target.ext,
      bytes: st.size,
      sha256: '',
      sheetNames: [],
      activeSheetIndex: 0,
      activeSheetName: '',
      rowCount: 0,
      colCount: 0,
      truncatedRows: false,
      truncatedCols: false,
      rows: [],
      editable: false,
      readOnlyReason: 'too_large',
    };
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
    return {
      relPath: target.relPath,
      name: target.name,
      ext: target.ext,
      bytes: st.size,
      sha256,
      sheetNames: [],
      activeSheetIndex: 0,
      activeSheetName: '',
      rowCount: 0,
      colCount: 0,
      rowOffset,
      colOffset,
      truncatedRows: false,
      truncatedCols: false,
      rows: [],
      editable: false,
      readOnlyReason: zipCheck.reason,
    };
  }

  let mod: BetterOfficeModule;
  try {
    mod = await loadSpreadsheetEngine();
  } catch {
    return {
      relPath: target.relPath,
      name: target.name,
      ext: target.ext,
      bytes: st.size,
      sha256,
      sheetNames: [],
      activeSheetIndex: 0,
      activeSheetName: '',
      rowCount: 0,
      colCount: 0,
      truncatedRows: false,
      truncatedCols: false,
      rows: [],
      editable: false,
      readOnlyReason: 'encrypted_or_unsupported',
    };
  }

  let workbook: WorkbookHandle;
  try {
    workbook = mod.openWorkbook(rawBytes);
  } catch {
    return {
      relPath: target.relPath,
      name: target.name,
      ext: target.ext,
      bytes: st.size,
      sha256,
      sheetNames: [],
      activeSheetIndex: 0,
      activeSheetName: '',
      rowCount: 0,
      colCount: 0,
      truncatedRows: false,
      truncatedCols: false,
      rows: [],
      editable: false,
      readOnlyReason: classifyOpenError(rawBytes),
    };
  }

  try {
    const info = workbook.sheetInfo();
    const sheetNames = info.sheetNames;
    const sheetIds = info.sheetIds;
    if (sheetNames.length === 0) {
      return {
        relPath: target.relPath,
        name: target.name,
        ext: target.ext,
        bytes: st.size,
        sha256,
        sheetNames: [],
        activeSheetIndex: 0,
        activeSheetName: '',
        rowCount: 0,
        colCount: 0,
        truncatedRows: false,
        truncatedCols: false,
        rows: [],
        editable: false,
        readOnlyReason: 'corrupt_workbook',
      };
    }

    const rawIndex =
      typeof params.sheetIndex === 'number' && Number.isInteger(params.sheetIndex) ? params.sheetIndex : 0;
    const activeSheetIndex = Math.max(0, Math.min(sheetNames.length - 1, rawIndex));
    const activeSheetName = sheetNames[activeSheetIndex]!;
    const activeSheetId = sheetIds[activeSheetIndex]!;

    const usedRange = workbook.selectionData(activeSheetIndex, 0, 0, 'usedRange').usedRange;
    const usedRows = usedRange ? usedRange.bottom + 1 : 0;
    const usedCols = usedRange ? usedRange.right + 1 : 0;

    const editable = policyReason === undefined;
    const remainingRowsFromOffset = Math.max(0, usedRows - rowOffset);
    const remainingColsFromOffset = Math.max(0, usedCols - colOffset);
    const desiredRows =
      rowOffset === 0
        ? Math.max(remainingRowsFromOffset, editable ? MIN_DISPLAY_ROWS : Math.max(remainingRowsFromOffset, 1))
        : remainingRowsFromOffset;
    const desiredCols =
      colOffset === 0
        ? Math.max(remainingColsFromOffset, editable ? MIN_DISPLAY_COLS : Math.max(remainingColsFromOffset, 1))
        : remainingColsFromOffset;
    const targetCols = Math.min(requestedMaxCols, MAX_EXCEL_COL_INDEX + 1 - colOffset, desiredCols);
    const cellBudgetRows = targetCols > 0 ? Math.max(1, Math.floor(maxWindowCells / targetCols)) : requestedMaxRows;
    const targetRows = Math.min(requestedMaxRows, cellBudgetRows, MAX_EXCEL_ROW_INDEX + 1 - rowOffset, desiredRows);

    let rows: ProjectSpreadsheetCellView[][] = [];
    if (targetRows > 0 && targetCols > 0) {
      const startA1 = cellCoordsToA1(rowOffset, colOffset);
      const endA1 = cellCoordsToA1(rowOffset + targetRows - 1, colOffset + targetCols - 1);
      const readRes = workbook.readCells({
        ranges: [{ sheetId: activeSheetId, range: { kind: 'a1', a1: `${startA1}:${endA1}` } }],
      });
      const matrix = readRes.ok ? (readRes.ranges[0]?.cells ?? []) : [];
      rows = matrix.map((rowCells) =>
        rowCells.map((cell) => {
          const view: ProjectSpreadsheetCellView = { v: cell.displayText ?? '' };
          if (cell.formula !== null) view.f = true;
          return view;
        }),
      );
    }

    const truncatedRows = usedRows > rowOffset + rows.length;
    const truncatedCols = usedCols > colOffset + (rows[0]?.length ?? 0);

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
        rowCount: Math.max(usedRows, rowOffset + rows.length),
        colCount: Math.max(usedCols, colOffset + (rows[0]?.length ?? 0)),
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
  } finally {
    workbook.dispose();
  }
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
    const mod = await loadSpreadsheetEngine();
    let workbook: WorkbookHandle;
    try {
      workbook = mod.openWorkbook(rawBytes);
    } catch {
      throw new HostError('FILE_NOT_EDITABLE', {
        relPath: target.relPath,
        reason: 'Workbook is encrypted, corrupt, or unsupported.',
      });
    }
    try {
      const info = workbook.sheetInfo();
      if (
        !Number.isInteger(params.sheetIndex) ||
        params.sheetIndex < 0 ||
        params.sheetIndex >= info.sheetNames.length
      ) {
        throw new HostError('INVALID_FIELD', { field: 'sheetIndex', reason: 'Sheet index out of bounds.' });
      }
      const sheetName = info.sheetNames[params.sheetIndex]!;
      const sheetId = info.sheetIds[params.sheetIndex]!;
      const cell = readSingleCellFromWorkbook(workbook, params.sheetIndex, sheetId, row, col);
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
    } finally {
      workbook.dispose();
    }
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
  if (params.isRemote && (!params.expectedSha256 || !params.expectedSha256.trim())) {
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

    const mod = await loadSpreadsheetEngine();
    let workbook: WorkbookHandle;
    try {
      workbook = mod.openWorkbook(beforeBytes);
    } catch {
      throw new HostError('FILE_NOT_EDITABLE', {
        relPath: target.relPath,
        reason: 'Workbook is encrypted, corrupt, or unsupported.',
      });
    }

    try {
      const info = workbook.sheetInfo();
      if (
        !Number.isInteger(params.sheetIndex) ||
        params.sheetIndex < 0 ||
        params.sheetIndex >= info.sheetNames.length
      ) {
        throw new HostError('INVALID_FIELD', { field: 'sheetIndex', reason: 'Sheet index out of bounds.' });
      }
      const sheetName = info.sheetNames[params.sheetIndex]!;
      const sheetId = info.sheetIds[params.sheetIndex]!;

      let editResult: ReturnType<WorkbookHandle['editCell']>;
      try {
        editResult = workbook.editCell(params.sheetIndex, row, col, params.input);
      } catch (err) {
        throw new HostError('FILE_NOT_EDITABLE', {
          relPath: target.relPath,
          reason: err instanceof Error ? err.message : 'Unable to apply cell edit.',
        });
      }

      const updatedCell = readSingleCellFromWorkbook(workbook, params.sheetIndex, sheetId, row, col);
      const recalculated: ProjectSpreadsheetRecalculatedCell[] = [];
      const seen = new Set<string>();
      for (const rawRef of editResult.changed ?? []) {
        if (recalculated.length >= MAX_RECALCULATED_RETURNED) break;
        const parsed = parseQualifiedChangedRef(rawRef, params.sheetIndex, info.sheetNames);
        if (!parsed) continue;
        const key = `${parsed.sheetIndex}:${parsed.row}:${parsed.col}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const depSheetId = info.sheetIds[parsed.sheetIndex];
        if (!depSheetId) continue;
        const depCell = readSingleCellFromWorkbook(workbook, parsed.sheetIndex, depSheetId, parsed.row, parsed.col);
        recalculated.push({
          sheetIndex: parsed.sheetIndex,
          sheetName: parsed.sheetName,
          row: parsed.row,
          col: parsed.col,
          a1: depCell.a1,
          displayText: depCell.displayText,
          isFormula: depCell.isFormula,
        });
      }

      if (!editResult.applied) {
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

      let afterBytes: Uint8Array;
      try {
        afterBytes = workbook.saveWithWarnings().bytes;
      } catch (err) {
        throw new HostError('FILE_NOT_EDITABLE', {
          relPath: target.relPath,
          reason: err instanceof Error ? err.message : 'Unable to serialize workbook.',
        });
      }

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
    } finally {
      workbook.dispose();
    }
  });
}
