import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type {
  ProjectSpreadsheetCellReadResult,
  ProjectSpreadsheetEditCellResult,
  ProjectSpreadsheetReadOnlyReason,
  ProjectSpreadsheetSheetResult,
} from '../../../shared/projects';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';
import { toast } from '../../ui/toast';

export interface ProjectSpreadsheetEditorState {
  editable: boolean;
  sha256: string;
}

export interface ProjectSpreadsheetEditorProps {
  projectId: string;
  relPath: string;
  canWrite: boolean;
  reloadSeq?: number;
  onMutated?: () => void;
  onStateChange?: (state: ProjectSpreadsheetEditorState | undefined) => void;
}

export function columnIndexToLetters(col: number): string {
  let n = col + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

export function formatCellRef(row: number, col: number): string {
  return `${columnIndexToLetters(col)}${row + 1}`;
}

function isFileConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'FILE_CONFLICT') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('FILE_CONFLICT');
}

type SpreadsheetReadOnlyKey =
  | 'desktop.projects.xlsxReadOnlyLegacy'
  | 'desktop.projects.xlsxReadOnlyTooLarge'
  | 'desktop.projects.xlsxReadOnlyImmutable'
  | 'desktop.projects.xlsxReadOnlyPermission'
  | 'desktop.projects.xlsxReadOnlyUnsupported'
  | 'desktop.projects.xlsxReadOnlyCorrupt';

function readOnlyReasonI18nKey(reason: ProjectSpreadsheetReadOnlyReason): SpreadsheetReadOnlyKey {
  switch (reason) {
    case 'legacy_xls':
      return 'desktop.projects.xlsxReadOnlyLegacy';
    case 'too_large':
      return 'desktop.projects.xlsxReadOnlyTooLarge';
    case 'immutable_dir':
      return 'desktop.projects.xlsxReadOnlyImmutable';
    case 'no_write_permission':
      return 'desktop.projects.xlsxReadOnlyPermission';
    case 'corrupt_workbook':
      return 'desktop.projects.xlsxReadOnlyCorrupt';
    default:
      return 'desktop.projects.xlsxReadOnlyUnsupported';
  }
}

export function ProjectSpreadsheetEditor(props: ProjectSpreadsheetEditorProps) {
  const { t } = usePreferences();
  const [sheetIndex, setSheetIndex] = createSignal(0);
  const [sheetData, setSheetData] = createSignal<ProjectSpreadsheetSheetResult>();
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<unknown>();
  const [selectedCell, setSelectedCell] = createSignal<{ row: number; col: number }>({ row: 0, col: 0 });
  const [cellRawInput, setCellRawInput] = createSignal('');
  const [cellIsFormula, setCellIsFormula] = createSignal(false);
  const [cellRawLoaded, setCellRawLoaded] = createSignal(false);
  const [cellRawError, setCellRawError] = createSignal(false);
  const [loadingCell, setLoadingCell] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  const [draftInput, setDraftInput] = createSignal('');
  const [draftTouched, setDraftTouched] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [conflictNotice, setConflictNotice] = createSignal(false);
  const [highlightedKeys, setHighlightedKeys] = createSignal<ReadonlySet<string>>(new Set());

  let formulaInputRef: HTMLInputElement | undefined;
  let inlineInputRef: HTMLInputElement | undefined;
  let gridWrapRef: HTMLDivElement | undefined;
  let sheetReqSeq = 0;
  let cellReqSeq = 0;
  let lastFileKey = '';
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (highlightTimer) clearTimeout(highlightTimer);
  });

  const canEdit = createMemo(() => Boolean(props.canWrite && sheetData()?.editable));
  const colCount = createMemo(() => {
    const data = sheetData();
    if (!data) return 0;
    const rowWidth = data.rows.reduce((max, r) => Math.max(max, r.length), 0);
    return Math.max(rowWidth, data.colCount > 0 ? Math.min(data.colCount, 100) : 0);
  });
  const colIndices = createMemo(() => Array.from({ length: colCount() }, (_, i) => i));

  function clearHighlightSoon(keys: string[]) {
    if (highlightTimer) clearTimeout(highlightTimer);
    setHighlightedKeys(new Set(keys));
    highlightTimer = setTimeout(() => {
      setHighlightedKeys(new Set<string>());
      highlightTimer = undefined;
    }, 1250);
  }

  function canReadRawCells(res: ProjectSpreadsheetSheetResult | undefined): boolean {
    if (!res || res.ext !== '.xlsx' || res.sheetNames.length === 0) return false;
    return (
      res.readOnlyReason !== 'corrupt_workbook' &&
      res.readOnlyReason !== 'encrypted_or_unsupported' &&
      res.readOnlyReason !== 'too_large'
    );
  }

  async function loadSheet(targetSheetIndex: number, resetSelection = false) {
    const reqId = ++sheetReqSeq;
    setLoading(true);
    setLoadError(undefined);
    setConflictNotice(false);
    try {
      const res = await invoke<ProjectSpreadsheetSheetResult>('projects.spreadsheet.readSheet', {
        projectId: props.projectId,
        relPath: props.relPath,
        sheetIndex: targetSheetIndex,
      });
      if (reqId !== sheetReqSeq) return;
      setSheetData(res);
      setSheetIndex(res.activeSheetIndex);
      props.onStateChange?.({ editable: res.editable, sha256: res.sha256 });
      if (resetSelection) {
        setSelectedCell({ row: 0, col: 0 });
        setEditing(false);
        setDraftTouched(false);
      }
      const sel = resetSelection ? { row: 0, col: 0 } : selectedCell();
      const disp = res.rows[sel.row]?.[sel.col]?.v ?? '';
      setCellRawInput(disp);
      setDraftInput(disp);
      setDraftTouched(false);
      setCellIsFormula(Boolean(res.rows[sel.row]?.[sel.col]?.f));
      setCellRawError(false);
      if (canReadRawCells(res)) {
        setCellRawLoaded(false);
        void loadCellDetails(res.activeSheetIndex, sel.row, sel.col);
      } else {
        setCellRawLoaded(true);
      }
    } catch (err) {
      if (reqId !== sheetReqSeq) return;
      setLoadError(err);
      props.onStateChange?.(undefined);
    } finally {
      if (reqId === sheetReqSeq) setLoading(false);
    }
  }

  async function loadCellDetails(targetSheetIndex: number, row: number, col: number) {
    const data = sheetData();
    if (!canReadRawCells(data)) return;
    const reqId = ++cellReqSeq;
    setLoadingCell(true);
    setCellRawError(false);
    try {
      const res = await invoke<ProjectSpreadsheetCellReadResult>('projects.spreadsheet.readCell', {
        projectId: props.projectId,
        relPath: props.relPath,
        sheetIndex: targetSheetIndex,
        row,
        col,
      });
      if (reqId !== cellReqSeq) return;
      setCellRawInput(res.input);
      setCellIsFormula(res.isFormula);
      setCellRawLoaded(true);
      setCellRawError(false);
      if (!editing() || !draftTouched()) {
        setDraftInput(res.input);
      }
    } catch {
      if (reqId !== cellReqSeq) return;
      setCellRawError(true);
      setCellRawLoaded(false);
    } finally {
      if (reqId === cellReqSeq) setLoadingCell(false);
    }
  }

  createEffect(
    () => ({
      projectId: props.projectId,
      relPath: props.relPath,
      reloadSeq: props.reloadSeq ?? 0,
    }),
    ({ projectId, relPath }) => {
      const fileKey = `${projectId}:${relPath}`;
      const switchedFile = fileKey !== lastFileKey;
      lastFileKey = fileKey;
      setEditing(false);
      setDraftTouched(false);
      setConflictNotice(false);
      if (switchedFile) {
        cellReqSeq += 1;
        setSheetData(undefined);
        setLoadError(undefined);
        setSheetIndex(0);
        setSelectedCell({ row: 0, col: 0 });
        setCellRawInput('');
        setDraftInput('');
        setCellIsFormula(false);
        setCellRawLoaded(false);
        setCellRawError(false);
        setLoadingCell(false);
        setHighlightedKeys(new Set<string>());
        props.onStateChange?.(undefined);
        void loadSheet(0, true);
      } else {
        void loadSheet(untrack(sheetIndex), false);
      }
    },
  );

  function selectCell(row: number, col: number) {
    if (saving()) return;
    const cur = selectedCell();
    const sameCell = cur.row === row && cur.col === col;
    if (sameCell && editing()) return;
    if (sameCell && (cellRawLoaded() || loadingCell())) return;
    if (editing()) {
      setEditing(false);
    }
    setSelectedCell({ row, col });
    const data = sheetData();
    const cell = data?.rows[row]?.[col];
    setCellRawInput(cell?.v ?? '');
    setCellIsFormula(Boolean(cell?.f));
    setDraftInput(cell?.v ?? '');
    setDraftTouched(false);
    setCellRawError(false);
    if (canReadRawCells(data)) {
      setCellRawLoaded(false);
      void loadCellDetails(data!.activeSheetIndex, row, col);
    } else {
      setCellRawLoaded(true);
    }
  }

  function startEditing(target: 'inline' | 'formula' = 'inline', initialOverride?: string) {
    if (!canEdit() || saving()) return;
    const touched = initialOverride !== undefined;
    setDraftTouched(touched);
    setDraftInput(touched ? initialOverride : cellRawInput());
    setEditing(true);
    queueMicrotask(() => {
      if (target === 'formula') {
        formulaInputRef?.focus();
      } else if (inlineInputRef) {
        inlineInputRef.focus();
        const len = inlineInputRef.value.length;
        inlineInputRef.setSelectionRange?.(len, len);
      }
    });
  }

  function restoreGridFocus() {
    queueMicrotask(() => {
      gridWrapRef?.focus();
    });
  }

  function cancelEditing() {
    if (saving()) return;
    setEditing(false);
    setDraftTouched(false);
    setDraftInput(cellRawInput());
    restoreGridFocus();
  }

  async function commitEdit() {
    const data = sheetData();
    if (!data || !canEdit() || saving() || loadingCell()) return;
    if (data.ext === '.xlsx' && (!cellRawLoaded() || cellRawError())) return;
    const sel = selectedCell();
    const nextInput = draftInput();
    if (nextInput === cellRawInput()) {
      setEditing(false);
      setDraftTouched(false);
      restoreGridFocus();
      return;
    }

    setSaving(true);
    setConflictNotice(false);
    try {
      const res = await invoke<ProjectSpreadsheetEditCellResult>('projects.spreadsheet.editCell', {
        projectId: props.projectId,
        relPath: props.relPath,
        sheetIndex: data.activeSheetIndex,
        row: sel.row,
        col: sel.col,
        input: nextInput,
        expectedSha256: data.sha256,
      });

      const changedKeys: string[] = [`${data.activeSheetIndex}:${sel.row}:${sel.col}`];
      setSheetData((prev) => {
        if (!prev) return prev;
        const nextRows = prev.rows.map((r) => [...r]);
        while (nextRows.length <= sel.row) {
          nextRows.push(Array.from({ length: colCount() }, () => ({ v: '' })));
        }
        const targetRow = nextRows[sel.row]!;
        while (targetRow.length <= sel.col) targetRow.push({ v: '' });
        targetRow[sel.col] = { v: res.displayText, ...(res.isFormula ? { f: true } : {}) };

        for (const dep of res.recalculated) {
          if (dep.sheetIndex !== prev.activeSheetIndex) continue;
          if (dep.row < nextRows.length && dep.col < colCount()) {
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

      setCellRawInput(res.input);
      setCellIsFormula(res.isFormula);
      setCellRawLoaded(true);
      setCellRawError(false);
      setDraftInput(res.input);
      setDraftTouched(false);
      setEditing(false);
      restoreGridFocus();
      clearHighlightSoon(changedKeys);
      props.onStateChange?.({ editable: data.editable, sha256: res.sha256 });

      if (res.recalculated.length > 0) {
        toast.success(
          t('desktop.projects.xlsxRecalculatedToast', {
            cell: res.a1,
            count: res.recalculated.length,
          }),
        );
      } else {
        toast.success(t('desktop.projects.xlsxSavedToast', { cell: res.a1 }));
      }
      props.onMutated?.();
    } catch (err) {
      if (isFileConflictError(err)) {
        setConflictNotice(true);
        setEditing(false);
      } else {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSaving(false);
    }
  }

  function handleGridKeyDown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    const data = sheetData();
    if (!data || editing() || saving()) return;
    const maxRow = Math.max(0, data.rows.length - 1);
    const maxCol = Math.max(0, colCount() - 1);
    const cur = selectedCell();

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectCell(Math.max(0, cur.row - 1), cur.col);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectCell(Math.min(maxRow, cur.row + 1), cur.col);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      selectCell(cur.row, Math.max(0, cur.col - 1));
    } else if (e.key === 'ArrowRight' || e.key === 'Tab') {
      e.preventDefault();
      const delta = e.key === 'Tab' && e.shiftKey ? -1 : 1;
      selectCell(cur.row, Math.max(0, Math.min(maxCol, cur.col + delta)));
    } else if (e.key === 'Enter' || e.key === 'F2') {
      if (canEdit()) {
        e.preventDefault();
        startEditing('inline');
      }
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (canEdit()) {
        e.preventDefault();
        startEditing('inline', e.key);
      }
    }
  }

  function handleEditKeyDown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      void commitEdit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelEditing();
    }
  }

  function handleSwitchSheet(nextIdx: number) {
    if (saving() || nextIdx === sheetIndex()) return;
    setEditing(false);
    setSheetIndex(nextIdx);
    void loadSheet(nextIdx, true);
  }

  return (
    <div class="project-xlsx-editor-root">
      <Show when={loadError()}>
        <ErrorNotice error={loadError()} />
      </Show>

      <Show when={loading() && !sheetData()}>
        <Loading active />
      </Show>

      <Show when={sheetData()}>
        {(data) => (
          <>
            <Show when={conflictNotice()}>
              <div class="project-rollover-rail project-xlsx-notice">
                <span>{t('desktop.projects.xlsxConflictNotice')}</span>
                <button
                  type="button"
                  class="project-neutral-cta"
                  onClick={() => void loadSheet(data().activeSheetIndex, false)}
                >
                  {t('desktop.projects.xlsxReload')}
                </button>
              </div>
            </Show>

            <Show when={!data().editable && data().readOnlyReason}>
              {(reason) => (
                <div class="project-rollover-rail project-xlsx-notice project-xlsx-notice-inline">
                  <Icon name="shield" size="xs" />
                  <span>{t(readOnlyReasonI18nKey(reason()))}</span>
                </div>
              )}
            </Show>

            <Show when={data().truncatedRows || data().truncatedCols}>
              <div class="project-rollover-rail project-xlsx-notice project-xlsx-notice-inline">
                <span>
                  {t('desktop.projects.xlsxTruncatedNotice', {
                    rows: data().rows.length,
                    cols: colCount(),
                  })}
                </span>
              </div>
            </Show>

            <Show when={data().sheetNames.length > 0}>
              <div class="project-xlsx-toolbar">
                <Show when={data().sheetNames.length > 1}>
                  <div class="project-tabs" role="tablist">
                    <For each={data().sheetNames}>
                      {(name, idx) => (
                        <button
                          type="button"
                          role="tab"
                          aria-selected={data().activeSheetIndex === idx() ? 'true' : 'false'}
                          class={['project-tab-btn', { 'is-active': data().activeSheetIndex === idx() }]}
                          onClick={() => handleSwitchSheet(idx())}
                        >
                          {name}
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
                <span class="project-conv-meta project-xlsx-dims">
                  {t('desktop.projects.xlsxGridDimensions', {
                    rows: data().rowCount,
                    cols: data().colCount,
                  })}
                </span>
              </div>

              <div class="project-xlsx-formula-bar">
                <span class="project-xlsx-ref-badge" aria-label="Selected cell">
                  {formatCellRef(selectedCell().row, selectedCell().col)}
                </span>
                <span class={['project-xlsx-fx', { 'is-formula': cellIsFormula() }]} aria-hidden="true">
                  fx
                </span>
                <input
                  ref={formulaInputRef}
                  type="text"
                  class="project-xlsx-formula-input"
                  value={editing() ? draftInput() : cellRawInput()}
                  readonly={!canEdit() || saving()}
                  placeholder={t('desktop.projects.xlsxFormulaPlaceholder')}
                  aria-label="Formula bar"
                  onFocus={() => {
                    if (canEdit() && !editing()) {
                      setDraftTouched(false);
                      setDraftInput(cellRawInput());
                      setEditing(true);
                    }
                  }}
                  onInput={(e) => {
                    if (!canEdit()) return;
                    if (!editing()) setEditing(true);
                    setDraftTouched(true);
                    setDraftInput(e.currentTarget.value);
                  }}
                  onKeyDown={handleEditKeyDown}
                />
                <Show when={loadingCell() && !editing()}>
                  <span class="project-conv-meta">…</span>
                </Show>
                <Show when={editing()}>
                  <div class="project-xlsx-formula-actions">
                    <button type="button" class="project-ghost-btn" disabled={saving()} onClick={cancelEditing}>
                      {t('desktop.projects.cancelEdit')}
                    </button>
                    <button
                      type="button"
                      class="project-neutral-cta"
                      disabled={
                        saving() || loadingCell() || (data().ext === '.xlsx' && (!cellRawLoaded() || cellRawError()))
                      }
                      onClick={() => void commitEdit()}
                    >
                      {saving() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                    </button>
                  </div>
                </Show>
              </div>

              <div
                ref={gridWrapRef}
                class="project-csv-wrap project-xlsx-wrap"
                tabindex={0}
                onKeyDown={handleGridKeyDown}
              >
                <table class="project-csv-table project-xlsx-table">
                  <thead>
                    <tr>
                      <th class="project-xlsx-corner" aria-hidden="true" />
                      <For each={colIndices()}>
                        {(colIdx) => (
                          <th class={['project-xlsx-col-hdr', { 'is-selected': selectedCell().col === colIdx }]}>
                            {columnIndexToLetters(colIdx)}
                          </th>
                        )}
                      </For>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={data().rows}>
                      {(rowCells, rowIdx) => (
                        <tr>
                          <th class={['project-xlsx-row-hdr', { 'is-selected': selectedCell().row === rowIdx() }]}>
                            {rowIdx() + 1}
                          </th>
                          <For each={colIndices()}>
                            {(colIdx) => {
                              const cell = () => rowCells[colIdx];
                              const isSelected = () => selectedCell().row === rowIdx() && selectedCell().col === colIdx;
                              const isEditingCell = () => isSelected() && editing();
                              const isHighlighted = () =>
                                highlightedKeys().has(`${data().activeSheetIndex}:${rowIdx()}:${colIdx}`);
                              return (
                                <td
                                  class={[
                                    'project-xlsx-cell',
                                    {
                                      'is-selected': isSelected(),
                                      'is-formula': Boolean(cell()?.f),
                                      'is-recalculated': isHighlighted(),
                                    },
                                  ]}
                                  data-cell-ref={formatCellRef(rowIdx(), colIdx)}
                                  onClick={() => selectCell(rowIdx(), colIdx)}
                                  onDblClick={() => {
                                    selectCell(rowIdx(), colIdx);
                                    startEditing('inline');
                                  }}
                                >
                                  <Show
                                    when={isEditingCell()}
                                    fallback={<span class="project-xlsx-cell-text">{cell()?.v ?? ''}</span>}
                                  >
                                    <input
                                      ref={inlineInputRef}
                                      type="text"
                                      class="project-xlsx-cell-input"
                                      value={draftInput()}
                                      disabled={saving()}
                                      onClick={(e) => e.stopPropagation()}
                                      onInput={(e) => {
                                        setDraftTouched(true);
                                        setDraftInput(e.currentTarget.value);
                                      }}
                                      onKeyDown={handleEditKeyDown}
                                    />
                                  </Show>
                                </td>
                              );
                            }}
                          </For>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}
