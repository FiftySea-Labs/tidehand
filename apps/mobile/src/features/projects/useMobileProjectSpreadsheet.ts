import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MobileProjectSpreadsheetCellReadResult,
  MobileProjectSpreadsheetEditCellResult,
  MobileProjectSpreadsheetSheetResult,
} from './projectMediaClient';

export function colIndexToLetters(col: number): string {
  let n = col + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

export function isConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'FILE_CONFLICT') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('FILE_CONFLICT');
}

export interface EditingCellState {
  sheetIndex: number;
  sheetName: string;
  row: number;
  col: number;
  a1: string;
  initialInput: string;
  draftInput: string;
  displayText: string;
  isFormula: boolean;
  loadingRaw: boolean;
  rawLoadFailed: boolean;
}

export interface MobileSpreadsheetNotifications {
  onSaved: (a1: string, recalculatedCount: number) => void;
  onConflict: () => void;
  onError: (message: string) => void;
}

export interface UseMobileProjectSpreadsheetParams {
  relPath: string;
  canEdit: boolean;
  onReadSheet: (relPath: string, sheetIndex?: number) => Promise<MobileProjectSpreadsheetSheetResult>;
  onReadCell: (
    relPath: string,
    sheetIndex: number,
    row: number,
    col: number,
  ) => Promise<MobileProjectSpreadsheetCellReadResult>;
  onEditCell: (params: {
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string;
    expectedSha256: string;
  }) => Promise<MobileProjectSpreadsheetEditCellResult>;
  notifications: MobileSpreadsheetNotifications;
}

/**
 * Manages mobile `.xlsx` spreadsheet loading, sheet switching, and cell editing state.
 * Stores caller callbacks in refs so parent re-renders with new inline closures never
 * wipe the loaded sheet back to a spinner or dismiss an open cell editor.
 */
export function useMobileProjectSpreadsheet(params: UseMobileProjectSpreadsheetParams) {
  const { relPath, canEdit, onReadSheet, onReadCell, onEditCell, notifications } = params;

  const onReadSheetRef = useRef(onReadSheet);
  const onReadCellRef = useRef(onReadCell);
  const onEditCellRef = useRef(onEditCell);
  const notificationsRef = useRef(notifications);
  onReadSheetRef.current = onReadSheet;
  onReadCellRef.current = onReadCell;
  onEditCellRef.current = onEditCell;
  notificationsRef.current = notifications;

  const [sheetIndex, setSheetIndex] = useState(0);
  const [sheet, setSheet] = useState<MobileProjectSpreadsheetSheetResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingCell, setEditingCell] = useState<EditingCellState | null>(null);
  const [saving, setSaving] = useState(false);
  const [highlighted, setHighlighted] = useState<ReadonlySet<string>>(() => new Set());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sheetReadSeqRef = useRef(0);
  const cellReadSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      sheetReadSeqRef.current += 1;
      cellReadSeqRef.current += 1;
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const loadSheet = useCallback(
    async (targetIndex: number) => {
      const seq = ++sheetReadSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await onReadSheetRef.current(relPath, targetIndex);
        if (seq !== sheetReadSeqRef.current) return;
        setSheet(res);
        setSheetIndex(res.activeSheetIndex);
      } catch (err) {
        if (seq !== sheetReadSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === sheetReadSeqRef.current) setLoading(false);
      }
    },
    [relPath],
  );

  useEffect(() => {
    setSheetIndex(0);
    setSheet(null);
    setEditingCell(null);
    void loadSheet(0);
  }, [relPath, loadSheet]);

  const editable = Boolean(canEdit && sheet?.editable);
  const colCount = useMemo(() => {
    if (!sheet) return 0;
    const widthFromRows = sheet.rows.reduce((max, r) => Math.max(max, r.length), 0);
    return Math.max(widthFromRows, Math.min(sheet.colCount, 40));
  }, [sheet]);

  const flashHighlights = useCallback((keys: string[]) => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    setHighlighted(new Set(keys));
    highlightTimerRef.current = setTimeout(() => {
      setHighlighted(new Set());
      highlightTimerRef.current = null;
    }, 1250);
  }, []);

  const handleSelectSheet = useCallback(
    (idx: number) => {
      if (idx !== sheetIndex && !saving) {
        setSheetIndex(idx);
        void loadSheet(idx);
      }
    },
    [loadSheet, saving, sheetIndex],
  );

  const handleTapCell = useCallback(
    (row: number, col: number) => {
      if (!sheet || !editable || saving) return;
      const cell = sheet.rows[row]?.[col];
      const a1 = `${colIndexToLetters(col)}${row + 1}`;
      const fallbackText = cell?.v ?? '';
      const seq = ++cellReadSeqRef.current;

      setEditingCell({
        sheetIndex: sheet.activeSheetIndex,
        sheetName: sheet.activeSheetName,
        row,
        col,
        a1,
        initialInput: fallbackText,
        draftInput: fallbackText,
        displayText: fallbackText,
        isFormula: Boolean(cell?.f),
        loadingRaw: true,
        rawLoadFailed: false,
      });

      void onReadCellRef
        .current(relPath, sheet.activeSheetIndex, row, col)
        .then((res) => {
          if (seq !== cellReadSeqRef.current) return;
          setEditingCell((cur) => {
            if (!cur || cur.row !== row || cur.col !== col) return cur;
            const userTyped = cur.draftInput !== cur.initialInput;
            return {
              ...cur,
              a1: res.a1,
              initialInput: res.input,
              draftInput: userTyped ? cur.draftInput : res.input,
              displayText: res.displayText,
              isFormula: res.isFormula,
              loadingRaw: false,
              rawLoadFailed: false,
            };
          });
        })
        .catch((err) => {
          if (seq !== cellReadSeqRef.current) return;
          notificationsRef.current.onError(err instanceof Error ? err.message : String(err));
          setEditingCell((cur) => (cur ? { ...cur, loadingRaw: false, rawLoadFailed: true } : null));
        });
    },
    [editable, relPath, saving, sheet],
  );

  const handleSaveCell = useCallback(async () => {
    if (!sheet || !editingCell || saving || editingCell.loadingRaw || editingCell.rawLoadFailed) return;
    if (editingCell.draftInput === editingCell.initialInput) {
      setEditingCell(null);
      return;
    }
    setSaving(true);
    try {
      const res = await onEditCellRef.current({
        relPath,
        sheetIndex: editingCell.sheetIndex,
        row: editingCell.row,
        col: editingCell.col,
        input: editingCell.draftInput,
        expectedSha256: sheet.sha256,
      });

      const changedKeys: string[] = [`${editingCell.sheetIndex}:${editingCell.row}:${editingCell.col}`];
      setSheet((prev) => {
        if (!prev) return prev;
        const nextRows = prev.rows.map((r) => [...r]);
        while (nextRows.length <= editingCell.row) {
          nextRows.push(Array.from({ length: colCount }, () => ({ v: '' })));
        }
        const rowArr = nextRows[editingCell.row]!;
        while (rowArr.length <= editingCell.col) rowArr.push({ v: '' });
        rowArr[editingCell.col] = { v: res.displayText, ...(res.isFormula ? { f: true } : {}) };

        for (const dep of res.recalculated) {
          if (dep.sheetIndex !== prev.activeSheetIndex) continue;
          if (dep.row < nextRows.length && dep.col < colCount) {
            const depRow = nextRows[dep.row]!;
            while (depRow.length <= dep.col) depRow.push({ v: '' });
            depRow[dep.col] = { v: dep.displayText, ...(dep.isFormula ? { f: true } : {}) };
            changedKeys.push(`${dep.sheetIndex}:${dep.row}:${dep.col}`);
          }
        }
        return {
          ...prev,
          rows: nextRows,
          sha256: res.sha256,
          bytes: res.bytes,
        };
      });

      setEditingCell(null);
      flashHighlights(changedKeys);
      notificationsRef.current.onSaved(res.a1, res.recalculated.length);
    } catch (err) {
      if (isConflictError(err)) {
        setEditingCell(null);
        notificationsRef.current.onConflict();
        void loadSheet(sheet.activeSheetIndex);
      } else {
        notificationsRef.current.onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSaving(false);
    }
  }, [colCount, editingCell, flashHighlights, loadSheet, relPath, saving, sheet]);

  const handleRetryReadCell = useCallback(() => {
    if (!editingCell || saving || editingCell.loadingRaw) return;
    const { sheetIndex: targetSheet, row, col } = editingCell;
    const seq = ++cellReadSeqRef.current;
    setEditingCell((cur) => (cur ? { ...cur, loadingRaw: true, rawLoadFailed: false } : null));
    void onReadCellRef
      .current(relPath, targetSheet, row, col)
      .then((res) => {
        if (seq !== cellReadSeqRef.current) return;
        setEditingCell((cur) => {
          if (!cur || cur.row !== row || cur.col !== col) return cur;
          const userTyped = cur.draftInput !== cur.initialInput;
          return {
            ...cur,
            a1: res.a1,
            initialInput: res.input,
            draftInput: userTyped ? cur.draftInput : res.input,
            displayText: res.displayText,
            isFormula: res.isFormula,
            loadingRaw: false,
            rawLoadFailed: false,
          };
        });
      })
      .catch((err) => {
        if (seq !== cellReadSeqRef.current) return;
        notificationsRef.current.onError(err instanceof Error ? err.message : String(err));
        setEditingCell((cur) => (cur ? { ...cur, loadingRaw: false, rawLoadFailed: true } : null));
      });
  }, [editingCell, relPath, saving]);

  return {
    sheetIndex,
    sheet,
    loading,
    error,
    editingCell,
    setEditingCell,
    saving,
    highlighted,
    editable,
    colCount,
    handleSelectSheet,
    handleTapCell,
    handleRetryReadCell,
    handleSaveCell,
  };
}
