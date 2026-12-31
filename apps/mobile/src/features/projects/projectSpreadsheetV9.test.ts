import assert from 'node:assert/strict';
import test from 'node:test';
import { createReactHookHarness } from '../../__tests__/createReactHookHarness';
import {
  editRemoteProjectSpreadsheetCell,
  hasProjectsV9Capability,
  readRemoteProjectSpreadsheetCell,
  readRemoteProjectSpreadsheetSheet,
  type MobileProjectSpreadsheetCellReadResult,
  type MobileProjectSpreadsheetEditCellResult,
  type MobileProjectSpreadsheetSheetResult,
} from './projectMediaClient';
import { useMobileProjectSpreadsheet, type UseMobileProjectSpreadsheetParams } from './useMobileProjectSpreadsheet';
import { MOBILE_REMOTE_CAPABILITIES } from '../../transport/connectHost';

test('Mobile projects-v9 capability advertisement and spreadsheet RPC client', async () => {
  assert.equal((MOBILE_REMOTE_CAPABILITIES as readonly string[]).includes('projects-v9'), true);
  assert.equal(hasProjectsV9Capability(new Set(['projects-v1', 'projects-v9'])), true);
  assert.equal(hasProjectsV9Capability(['projects-v1', 'projects-v9']), true);
  assert.equal(hasProjectsV9Capability(new Set(['projects-v1', 'projects-v8'])), false);

  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const fakeRpc = {
    invoke: async (action: string, input: Record<string, unknown>) => {
      calls.push({ action, input });
      if (action === 'projects.spreadsheet.readSheet') {
        return {
          relPath: 'budget.xlsx',
          name: 'budget.xlsx',
          ext: '.xlsx',
          bytes: 1024,
          sha256: 'sha-1',
          sheetNames: ['Budget'],
          activeSheetIndex: 0,
          activeSheetName: 'Budget',
          rowCount: 2,
          colCount: 2,
          truncatedRows: false,
          truncatedCols: false,
          rows: [
            [{ v: 'Item' }, { v: 'Amount' }],
            [{ v: 'Q1' }, { v: '100' }],
          ],
          editable: true,
        };
      }
      if (action === 'projects.spreadsheet.readCell') {
        return {
          relPath: 'budget.xlsx',
          sheetIndex: 0,
          sheetName: 'Budget',
          row: 1,
          col: 1,
          a1: 'B2',
          input: '100',
          displayText: '100',
          isFormula: false,
          sha256: 'sha-1',
          editable: true,
        };
      }
      return {
        relPath: 'budget.xlsx',
        sheetIndex: 0,
        sheetName: 'Budget',
        row: 1,
        col: 1,
        a1: 'B2',
        applied: true,
        input: '=50*4',
        displayText: '200',
        isFormula: true,
        recalculated: [
          {
            sheetIndex: 0,
            sheetName: 'Budget',
            row: 2,
            col: 1,
            a1: 'B3',
            displayText: '200',
            isFormula: true,
          },
        ],
        sha256: 'sha-2',
        bytes: 1040,
      };
    },
  };

  // Without projects-v9 -> HOST_UPGRADE_REQUIRED
  const v8Caps = new Set(['projects-v1', 'projects-v8']);
  await assert.rejects(
    () => readRemoteProjectSpreadsheetSheet(fakeRpc as never, v8Caps, { projectId: 'prj_1', relPath: 'budget.xlsx' }),
    /HOST_UPGRADE_REQUIRED/,
  );
  await assert.rejects(
    () =>
      editRemoteProjectSpreadsheetCell(fakeRpc as never, v8Caps, {
        projectId: 'prj_1',
        relPath: 'budget.xlsx',
        sheetIndex: 0,
        row: 1,
        col: 1,
        input: '200',
        expectedSha256: 'sha-1',
      }),
    /HOST_UPGRADE_REQUIRED/,
  );

  // With projects-v9 -> forwards exact RPC actions & expectedSha256
  const v9Caps = new Set(['projects-v1', 'projects-v9']);
  const sheet = await readRemoteProjectSpreadsheetSheet(fakeRpc as never, v9Caps, {
    projectId: 'prj_1',
    relPath: 'budget.xlsx',
    sheetIndex: 0,
  });
  assert.equal(sheet.editable, true);

  const cell = await readRemoteProjectSpreadsheetCell(fakeRpc as never, v9Caps, {
    projectId: 'prj_1',
    relPath: 'budget.xlsx',
    sheetIndex: 0,
    row: 1,
    col: 1,
  });
  assert.equal(cell.a1, 'B2');

  const edited = await editRemoteProjectSpreadsheetCell(fakeRpc as never, v9Caps, {
    projectId: 'prj_1',
    relPath: 'budget.xlsx',
    sheetIndex: 0,
    row: 1,
    col: 1,
    input: '=50*4',
    expectedSha256: 'sha-1',
  });
  assert.equal(edited.displayText, '200');
  assert.equal(edited.recalculated.length, 1);
  assert.deepEqual(
    calls.map((c) => c.action),
    ['projects.spreadsheet.readSheet', 'projects.spreadsheet.readCell', 'projects.spreadsheet.editCell'],
  );
  assert.equal(calls[2]?.input.expectedSha256, 'sha-1');
});

test('useMobileProjectSpreadsheet preserves loaded sheet and open cell editor when parent re-renders with new callback references', async () => {
  const readSheetCalls: Array<{ relPath: string; sheetIndex?: number; callbackId: number }> = [];
  const editCellCalls: Array<{ callbackId: number; input: string }> = [];
  const savedToasts: Array<{ a1: string; count: number }> = [];

  const makeSheet = (relPath: string, value: string): MobileProjectSpreadsheetSheetResult => ({
    relPath,
    name: relPath,
    ext: '.xlsx',
    bytes: 2048,
    sha256: `sha-${relPath}`,
    sheetNames: ['Budget'],
    activeSheetIndex: 0,
    activeSheetName: 'Budget',
    rowCount: 2,
    colCount: 2,
    truncatedRows: false,
    truncatedCols: false,
    rows: [
      [{ v: 'Item' }, { v: 'Amount' }],
      [{ v: 'Q1' }, { v: value }],
    ],
    editable: true,
  });

  const makeProps = (relPath: string, callbackId: number): UseMobileProjectSpreadsheetParams => ({
    relPath,
    canEdit: true,
    onReadSheet: async (path, sheetIndex) => {
      readSheetCalls.push({ relPath: path, sheetIndex, callbackId });
      return makeSheet(path, path === 'budget.xlsx' ? '100' : '500');
    },
    onReadCell: async (path, sheetIndex, row, col): Promise<MobileProjectSpreadsheetCellReadResult> => ({
      relPath: path,
      sheetIndex,
      sheetName: 'Budget',
      row,
      col,
      a1: 'B2',
      input: '100',
      displayText: '100',
      isFormula: false,
      sha256: `sha-${path}`,
      editable: true,
    }),
    onEditCell: async (params): Promise<MobileProjectSpreadsheetEditCellResult> => {
      editCellCalls.push({ callbackId, input: params.input });
      return {
        relPath: params.relPath,
        sheetIndex: params.sheetIndex,
        sheetName: 'Budget',
        row: params.row,
        col: params.col,
        a1: 'B2',
        applied: true,
        input: params.input,
        displayText: params.input,
        isFormula: false,
        recalculated: [],
        sha256: 'sha-updated',
        bytes: 2100,
      };
    },
    notifications: {
      onSaved: (a1, count) => savedToasts.push({ a1, count }),
      onConflict: () => {},
      onError: () => {},
    },
  });

  const harness = createReactHookHarness(useMobileProjectSpreadsheet);
  try {
    harness.render(makeProps('budget.xlsx', 1));
    await harness.flush();

    assert.equal(readSheetCalls.length, 1);
    assert.equal(harness.current.loading, false);
    assert.equal(harness.current.sheet?.rows[1]?.[1]?.v, '100');

    // Open a cell editor so we also verify parent re-renders never dismiss it.
    harness.current.handleTapCell(1, 1);
    await harness.flush();
    assert.equal(harness.current.editingCell?.a1, 'B2');
    assert.equal(harness.current.editingCell?.loadingRaw, false);

    // Simulate repeated iPad split-pane / live-event parent re-renders passing brand-new inline closures.
    harness.render(makeProps('budget.xlsx', 2));
    await harness.flush();
    harness.render(makeProps('budget.xlsx', 3));
    await harness.flush();

    assert.equal(readSheetCalls.length, 1, 're-rendering with new callback refs must not re-fetch the sheet');
    assert.equal(harness.current.loading, false, 'sheet must not revert to loading spinner');
    assert.equal(harness.current.sheet?.rows[1]?.[1]?.v, '100', 'loaded sheet must remain intact');
    assert.equal(harness.current.editingCell?.a1, 'B2', 'open cell editor must remain open');

    // Editing and saving uses the latest callback ref (callbackId === 3).
    harness.current.setEditingCell((cur) => (cur ? { ...cur, draftInput: '250' } : null));
    await harness.flush();
    await harness.current.handleSaveCell();
    await harness.flush();

    assert.deepEqual(editCellCalls, [{ callbackId: 3, input: '250' }]);
    assert.equal(harness.current.sheet?.rows[1]?.[1]?.v, '250');
    assert.deepEqual(savedToasts, [{ a1: 'B2', count: 0 }]);

    // Switching to a different workbook file MUST reset and load the new file once.
    harness.render(makeProps('q2.xlsx', 4));
    await harness.flush();
    assert.equal(readSheetCalls.length, 2);
    assert.equal(readSheetCalls[1]?.relPath, 'q2.xlsx');
    assert.equal(harness.current.sheet?.rows[1]?.[1]?.v, '500');
  } finally {
    harness.unmount();
  }
});
