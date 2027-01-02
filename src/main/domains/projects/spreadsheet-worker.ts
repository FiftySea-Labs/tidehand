/**
 * Isolated heap-capped `.xlsx` WASM worker entry (`projects-v9`).
 *
 * Runs inside a dedicated child process (`Electron.utilityProcess` on Desktop or
 * `node:child_process.fork` on Headless Server and tests) with `--max-old-space-size=192`
 * and zero filesystem write or database privileges. Accepts already-validated workbook
 * byte buffers over IPC and returns pure JSON metadata plus optional serialized `.xlsx` bytes.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { WorkbookHandle } from '@betteroffice/xlsx';
import type { ProjectSpreadsheetCellView, ProjectSpreadsheetRecalculatedCell } from '../../../shared/projects';

const MAX_EXCEL_ROW_INDEX = 1_048_575;
const MAX_EXCEL_COL_INDEX = 16_383;
const MAX_RECALCULATED_RETURNED = 500;
const MIN_DISPLAY_ROWS = 20;
const MIN_DISPLAY_COLS = 8;

type BetterOfficeModule = typeof import('@betteroffice/xlsx');

export interface SpreadsheetWorkerSingleCell {
  readonly a1: string;
  readonly input: string;
  readonly displayText: string;
  readonly isFormula: boolean;
}

export type SpreadsheetWorkerRequest =
  | {
      readonly id: string;
      readonly op: 'readSheet';
      readonly bytes: Uint8Array;
      readonly params: {
        readonly sheetIndex?: number;
        readonly requestedMaxRows: number;
        readonly requestedMaxCols: number;
        readonly maxWindowCells: number;
        readonly rowOffset: number;
        readonly colOffset: number;
        readonly editable: boolean;
      };
    }
  | {
      readonly id: string;
      readonly op: 'readCell';
      readonly bytes: Uint8Array;
      readonly params: {
        readonly sheetIndex: number;
        readonly row: number;
        readonly col: number;
      };
    }
  | {
      readonly id: string;
      readonly op: 'editCell';
      readonly bytes: Uint8Array;
      readonly params: {
        readonly sheetIndex: number;
        readonly row: number;
        readonly col: number;
        readonly input: string;
      };
    }
  | {
      readonly id: string;
      readonly op: '__simulateFault';
      readonly fault: 'exit_crash' | 'hang' | 'oom';
    };

export type SpreadsheetWorkerResponse =
  | {
      readonly id: string;
      readonly op: 'readSheet';
      readonly result:
        | { readonly status: 'engine_load_failed' | 'open_failed' | 'empty_workbook' }
        | {
            readonly status: 'ok';
            readonly sheetNames: string[];
            readonly activeSheetIndex: number;
            readonly activeSheetName: string;
            readonly rowCount: number;
            readonly colCount: number;
            readonly truncatedRows: boolean;
            readonly truncatedCols: boolean;
            readonly rows: ProjectSpreadsheetCellView[][];
          };
    }
  | {
      readonly id: string;
      readonly op: 'readCell';
      readonly result:
        | { readonly status: 'engine_load_failed'; readonly reason: string }
        | { readonly status: 'open_failed' | 'invalid_sheet_index' }
        | {
            readonly status: 'ok';
            readonly sheetName: string;
            readonly cell: SpreadsheetWorkerSingleCell;
          };
    }
  | {
      readonly id: string;
      readonly op: 'editCell';
      readonly result:
        | { readonly status: 'engine_load_failed'; readonly reason: string }
        | { readonly status: 'open_failed' | 'invalid_sheet_index' }
        | { readonly status: 'edit_failed' | 'save_failed'; readonly reason: string }
        | {
            readonly status: 'ok';
            readonly applied: false;
            readonly sheetName: string;
            readonly updatedCell: SpreadsheetWorkerSingleCell;
          }
        | {
            readonly status: 'ok';
            readonly applied: true;
            readonly sheetName: string;
            readonly updatedCell: SpreadsheetWorkerSingleCell;
            readonly recalculated: ProjectSpreadsheetRecalculatedCell[];
            readonly afterBytes: Uint8Array;
          };
    }
  | {
      readonly id: string;
      readonly op: 'unexpected_error';
      readonly message: string;
    };

interface ElectronParentPortLike {
  on(event: 'message', listener: (messageEvent: { data?: unknown }) => void): void;
  postMessage(message: unknown): void;
}

let engineModulePromise: Promise<BetterOfficeModule> | null = null;

function resolveAnchorPath(): string {
  if (typeof __filename === 'string' && __filename) return __filename;
  return join(process.cwd(), 'package.json');
}

async function loadSpreadsheetEngine(): Promise<BetterOfficeModule> {
  if (!engineModulePromise) {
    engineModulePromise = (async () => {
      const mod = await import('@betteroffice/xlsx');
      let wasmBytes: Uint8Array | undefined;
      try {
        const req = createRequire(resolveAnchorPath());
        const entryPath = req.resolve('@betteroffice/xlsx');
        const rawWasmPath = join(dirname(entryPath), 'generated', 'xlsx_wasm_lean_bg.wasm');
        const unpackedWasmPath =
          rawWasmPath.includes('app.asar') && !rawWasmPath.includes('app.asar.unpacked')
            ? rawWasmPath.replace(/app\.asar(?=[/\\])/, 'app.asar.unpacked')
            : rawWasmPath;
        const wasmPath = existsSync(unpackedWasmPath) ? unpackedWasmPath : rawWasmPath;
        if (existsSync(wasmPath)) {
          wasmBytes = new Uint8Array(readFileSync(wasmPath));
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

function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  if (
    raw &&
    typeof raw === 'object' &&
    (raw as { type?: unknown }).type === 'Buffer' &&
    Array.isArray((raw as { data?: unknown }).data)
  ) {
    return Uint8Array.from((raw as { data: number[] }).data);
  }
  throw new Error('Expected Uint8Array workbook bytes.');
}

function columnIndexToLetters(col: number): string {
  let n = col + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters || 'A';
}

function cellCoordsToA1(row: number, col: number): string {
  return `${columnIndexToLetters(col)}${row + 1}`;
}

function parseA1Coords(rawA1: string): { row: number; col: number; a1: string } | null {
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

function readSingleCellFromWorkbook(
  workbook: WorkbookHandle,
  sheetIndex: number,
  sheetId: string,
  row: number,
  col: number,
): SpreadsheetWorkerSingleCell {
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

async function handleReadSheet(
  id: string,
  rawBytes: Uint8Array,
  params: Extract<SpreadsheetWorkerRequest, { op: 'readSheet' }>['params'],
): Promise<SpreadsheetWorkerResponse> {
  let mod: BetterOfficeModule;
  try {
    mod = await loadSpreadsheetEngine();
  } catch {
    return { id, op: 'readSheet', result: { status: 'engine_load_failed' } };
  }

  let workbook: WorkbookHandle;
  try {
    workbook = mod.openWorkbook(rawBytes);
  } catch {
    return { id, op: 'readSheet', result: { status: 'open_failed' } };
  }

  try {
    const info = workbook.sheetInfo();
    const sheetNames = info.sheetNames;
    const sheetIds = info.sheetIds;
    if (sheetNames.length === 0) {
      return { id, op: 'readSheet', result: { status: 'empty_workbook' } };
    }

    const rawIndex =
      typeof params.sheetIndex === 'number' && Number.isInteger(params.sheetIndex) ? params.sheetIndex : 0;
    const activeSheetIndex = Math.max(0, Math.min(sheetNames.length - 1, rawIndex));
    const activeSheetName = sheetNames[activeSheetIndex]!;
    const activeSheetId = sheetIds[activeSheetIndex]!;

    const usedRange = workbook.selectionData(activeSheetIndex, 0, 0, 'usedRange').usedRange;
    const usedRows = usedRange ? usedRange.bottom + 1 : 0;
    const usedCols = usedRange ? usedRange.right + 1 : 0;

    const { rowOffset, colOffset, editable, requestedMaxRows, requestedMaxCols, maxWindowCells } = params;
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

    return {
      id,
      op: 'readSheet',
      result: {
        status: 'ok',
        sheetNames,
        activeSheetIndex,
        activeSheetName,
        rowCount: Math.max(usedRows, rowOffset + rows.length),
        colCount: Math.max(usedCols, colOffset + (rows[0]?.length ?? 0)),
        truncatedRows,
        truncatedCols,
        rows,
      },
    };
  } finally {
    workbook.dispose();
  }
}

async function handleReadCell(
  id: string,
  rawBytes: Uint8Array,
  params: Extract<SpreadsheetWorkerRequest, { op: 'readCell' }>['params'],
): Promise<SpreadsheetWorkerResponse> {
  let mod: BetterOfficeModule;
  try {
    mod = await loadSpreadsheetEngine();
  } catch (err) {
    return {
      id,
      op: 'readCell',
      result: { status: 'engine_load_failed', reason: err instanceof Error ? err.message : String(err) },
    };
  }

  let workbook: WorkbookHandle;
  try {
    workbook = mod.openWorkbook(rawBytes);
  } catch {
    return { id, op: 'readCell', result: { status: 'open_failed' } };
  }

  try {
    const info = workbook.sheetInfo();
    if (!Number.isInteger(params.sheetIndex) || params.sheetIndex < 0 || params.sheetIndex >= info.sheetNames.length) {
      return { id, op: 'readCell', result: { status: 'invalid_sheet_index' } };
    }
    const sheetName = info.sheetNames[params.sheetIndex]!;
    const sheetId = info.sheetIds[params.sheetIndex]!;
    const cell = readSingleCellFromWorkbook(workbook, params.sheetIndex, sheetId, params.row, params.col);
    return {
      id,
      op: 'readCell',
      result: { status: 'ok', sheetName, cell },
    };
  } finally {
    workbook.dispose();
  }
}

async function handleEditCell(
  id: string,
  beforeBytes: Uint8Array,
  params: Extract<SpreadsheetWorkerRequest, { op: 'editCell' }>['params'],
): Promise<SpreadsheetWorkerResponse> {
  let mod: BetterOfficeModule;
  try {
    mod = await loadSpreadsheetEngine();
  } catch (err) {
    return {
      id,
      op: 'editCell',
      result: { status: 'engine_load_failed', reason: err instanceof Error ? err.message : String(err) },
    };
  }

  let workbook: WorkbookHandle;
  try {
    workbook = mod.openWorkbook(beforeBytes);
  } catch {
    return { id, op: 'editCell', result: { status: 'open_failed' } };
  }

  try {
    const info = workbook.sheetInfo();
    if (!Number.isInteger(params.sheetIndex) || params.sheetIndex < 0 || params.sheetIndex >= info.sheetNames.length) {
      return { id, op: 'editCell', result: { status: 'invalid_sheet_index' } };
    }
    const sheetName = info.sheetNames[params.sheetIndex]!;
    const sheetId = info.sheetIds[params.sheetIndex]!;

    let editResult: ReturnType<WorkbookHandle['editCell']>;
    try {
      editResult = workbook.editCell(params.sheetIndex, params.row, params.col, params.input);
    } catch (err) {
      return {
        id,
        op: 'editCell',
        result: {
          status: 'edit_failed',
          reason: err instanceof Error ? err.message : 'Unable to apply cell edit.',
        },
      };
    }

    const updatedCell = readSingleCellFromWorkbook(workbook, params.sheetIndex, sheetId, params.row, params.col);
    if (!editResult.applied) {
      return {
        id,
        op: 'editCell',
        result: { status: 'ok', applied: false, sheetName, updatedCell },
      };
    }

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

    let afterBytes: Uint8Array;
    try {
      afterBytes = workbook.saveWithWarnings().bytes;
    } catch (err) {
      return {
        id,
        op: 'editCell',
        result: {
          status: 'save_failed',
          reason: err instanceof Error ? err.message : 'Unable to serialize workbook.',
        },
      };
    }

    return {
      id,
      op: 'editCell',
      result: {
        status: 'ok',
        applied: true,
        sheetName,
        updatedCell,
        recalculated,
        afterBytes,
      },
    };
  } finally {
    workbook.dispose();
  }
}

async function dispatchRequest(raw: unknown): Promise<SpreadsheetWorkerResponse | null> {
  if (!raw || typeof raw !== 'object') return null;
  const req = raw as SpreadsheetWorkerRequest;
  if (typeof req.id !== 'string' || !req.id) return null;

  try {
    if (req.op === '__simulateFault') {
      if (process.env.TIDEHAND_SPREADSHEET_WORKER_ALLOW_TEST_FAULTS !== '1') {
        return { id: req.id, op: 'unexpected_error', message: 'Test fault simulation is disabled.' };
      }
      if (req.fault === 'exit_crash') {
        process.exit(137);
      }
      if (req.fault === 'oom') {
        const heapBlocks: number[][] = [];
        while (true) {
          heapBlocks.push(new Array<number>(512 * 1024).fill(heapBlocks.length + 1));
        }
      }
      if (req.fault === 'hang') {
        return await new Promise<never>(() => {
          // Intentionally never resolves to exercise parent per-call timeout handling.
        });
      }
      return { id: req.id, op: 'unexpected_error', message: 'Unknown simulated fault.' };
    }

    const reqId = req.id;
    const bytes = toUint8Array(req.bytes);
    if (req.op === 'readSheet') {
      return await handleReadSheet(req.id, bytes, req.params);
    }
    if (req.op === 'readCell') {
      return await handleReadCell(req.id, bytes, req.params);
    }
    if (req.op === 'editCell') {
      return await handleEditCell(req.id, bytes, req.params);
    }
    return { id: reqId, op: 'unexpected_error', message: 'Unsupported spreadsheet worker operation.' };
  } catch (err) {
    return {
      id: req.id,
      op: 'unexpected_error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function bindWorkerTransport(): void {
  const parentPort = (process as NodeJS.Process & { parentPort?: ElectronParentPortLike }).parentPort;
  if (parentPort && typeof parentPort.on === 'function' && typeof parentPort.postMessage === 'function') {
    parentPort.on('message', (event) => {
      void dispatchRequest(event?.data).then((response) => {
        if (response) parentPort.postMessage(response);
      });
    });
    return;
  }

  if (typeof process.send === 'function') {
    process.on('message', (message) => {
      void dispatchRequest(message).then((response) => {
        if (response && typeof process.send === 'function') {
          process.send(response);
        }
      });
    });
  }
}

bindWorkerTransport();
