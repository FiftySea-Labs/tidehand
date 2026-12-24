import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectFsDeltaEvent,
  ProjectRecord,
  ProjectSpreadsheetCellReadResult,
  ProjectSpreadsheetEditCellResult,
  ProjectSpreadsheetSheetResult,
} from '../../src/shared/projects';
import { ProjectFileStage } from '../../src/renderer/features/projects/ProjectFileStage';
import { ProjectSpreadsheetEditor } from '../../src/renderer/features/projects/ProjectSpreadsheetEditor';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Desktop ProjectSpreadsheetEditor (projects-v9)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    vi.restoreAllMocks();
  });

  it('loads workbook grid, inspects formula in formula bar, commits edit with recalc highlight, and handles conflicts', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    let nextEditShouldConflict = false;

    const sheetPayload: ProjectSpreadsheetSheetResult = {
      relPath: 'budget.xlsx',
      name: 'budget.xlsx',
      ext: '.xlsx',
      bytes: 2048,
      sha256: 'sha-v1',
      sheetNames: ['Budget', 'Summary'],
      activeSheetIndex: 0,
      activeSheetName: 'Budget',
      rowCount: 4,
      colCount: 2,
      truncatedRows: false,
      truncatedCols: false,
      rows: [
        [{ v: 'Item' }, { v: 'Amount' }],
        [{ v: 'Q1' }, { v: '100' }],
        [{ v: 'Q2' }, { v: '250' }],
        [{ v: 'Total' }, { v: '350', f: true }],
      ],
      editable: true,
    };

    const onMutated = vi.fn();
    view = renderWithProviders(
      () => <ProjectSpreadsheetEditor projectId="prj_1" relPath="budget.xlsx" canWrite={true} onMutated={onMutated} />,
      {
        language: 'en',
        handlers: {
          'projects.spreadsheet.readSheet': (input = {}) => {
            calls.push({ action: 'projects.spreadsheet.readSheet', input: input as Record<string, unknown> });
            return sheetPayload;
          },
          'projects.spreadsheet.readCell': (input = {}) => {
            calls.push({ action: 'projects.spreadsheet.readCell', input: input as Record<string, unknown> });
            const { row, col } = input as { row: number; col: number };
            if (row === 3 && col === 1) {
              return {
                relPath: 'budget.xlsx',
                sheetIndex: 0,
                sheetName: 'Budget',
                row: 3,
                col: 1,
                a1: 'B4',
                input: '=SUM(B2:B3)',
                displayText: '350',
                isFormula: true,
                sha256: 'sha-v1',
                editable: true,
              } satisfies ProjectSpreadsheetCellReadResult;
            }
            return {
              relPath: 'budget.xlsx',
              sheetIndex: 0,
              sheetName: 'Budget',
              row,
              col,
              a1: row === 1 && col === 1 ? 'B2' : 'A1',
              input: sheetPayload.rows[row]?.[col]?.v ?? '',
              displayText: sheetPayload.rows[row]?.[col]?.v ?? '',
              isFormula: false,
              sha256: 'sha-v1',
              editable: true,
            } satisfies ProjectSpreadsheetCellReadResult;
          },
          'projects.spreadsheet.editCell': (input = {}) => {
            calls.push({ action: 'projects.spreadsheet.editCell', input: input as Record<string, unknown> });
            if (nextEditShouldConflict) {
              const err = new Error('FILE_CONFLICT') as Error & { code?: string };
              err.code = 'FILE_CONFLICT';
              throw err;
            }
            return {
              relPath: 'budget.xlsx',
              sheetIndex: 0,
              sheetName: 'Budget',
              row: 1,
              col: 1,
              a1: 'B2',
              applied: true,
              input: '400',
              displayText: '400',
              isFormula: false,
              recalculated: [
                {
                  sheetIndex: 0,
                  sheetName: 'Budget',
                  row: 3,
                  col: 1,
                  a1: 'B4',
                  displayText: '650',
                  isFormula: true,
                },
              ],
              sha256: 'sha-v2',
              bytes: 2100,
            } satisfies ProjectSpreadsheetEditCellResult;
          },
        },
      },
    );

    await flushUi(5);

    // Sheet tabs & headers rendered
    expect(view.container.querySelectorAll('[role="tab"]').length).toBe(2);
    const cellB4 = view.container.querySelector<HTMLTableCellElement>('td[data-cell-ref="B4"]');
    expect(cellB4).not.toBeNull();
    expect(cellB4?.textContent).toBe('350');

    // Click B4 -> formula bar loads "=SUM(B2:B3)"
    cellB4!.click();
    await flushUi(4);
    const formulaInput = view.container.querySelector<HTMLInputElement>('.project-xlsx-formula-input');
    expect(formulaInput?.value).toBe('=SUM(B2:B3)');

    // Click B2 -> edit via formula bar & press Enter
    const cellB2 = view.container.querySelector<HTMLTableCellElement>('td[data-cell-ref="B2"]');
    cellB2!.click();
    await flushUi(4);
    formulaInput!.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    await flushUi(2);
    formulaInput!.value = '400';
    formulaInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(2);
    formulaInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi(5);

    const editCall = calls.find((c) => c.action === 'projects.spreadsheet.editCell');
    expect(editCall?.input.expectedSha256).toBe('sha-v1');
    expect(editCall?.input.input).toBe('400');
    expect(onMutated).toHaveBeenCalledTimes(1);

    // Both edited cell B2 and recalculated dependent B4 updated & highlighted
    const updatedB2 = view.container.querySelector<HTMLTableCellElement>('td[data-cell-ref="B2"]');
    const updatedB4 = view.container.querySelector<HTMLTableCellElement>('td[data-cell-ref="B4"]');
    expect(updatedB2?.textContent).toBe('400');
    expect(updatedB4?.textContent).toBe('650');
    expect(updatedB4?.classList.contains('is-recalculated')).toBe(true);

    // Trigger FILE_CONFLICT -> shows inline conflict rail with Reload button
    nextEditShouldConflict = true;
    formulaInput!.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    await flushUi(2);
    formulaInput!.value = '999';
    formulaInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(2);
    formulaInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi(5);

    expect(view.container.textContent).toContain('This workbook changed on disk');
    const conflictNotice = view.container.querySelector('.project-xlsx-notice');
    expect(conflictNotice?.classList.contains('project-xlsx-notice-inline')).toBe(false);
  });

  it('renders calm read-only notice for legacy .xls workbooks', async () => {
    view = renderWithProviders(() => <ProjectSpreadsheetEditor projectId="prj_1" relPath="old.xls" canWrite={true} />, {
      language: 'en',
      handlers: {
        'projects.spreadsheet.readSheet': () =>
          ({
            relPath: 'old.xls',
            name: 'old.xls',
            ext: '.xls',
            bytes: 512,
            sha256: 'sha-xls',
            sheetNames: ['Sheet1'],
            activeSheetIndex: 0,
            activeSheetName: 'Sheet1',
            rowCount: 1,
            colCount: 1,
            truncatedRows: false,
            truncatedCols: false,
            rows: [[{ v: 'Legacy' }]],
            editable: false,
            readOnlyReason: 'legacy_xls',
          }) satisfies ProjectSpreadsheetSheetResult,
      },
    });
    await flushUi(5);

    expect(view.container.textContent).toContain('legacy .xls');
    const readOnlyNotice = view.container.querySelector('.project-xlsx-notice');
    expect(readOnlyNotice?.classList.contains('project-xlsx-notice-inline')).toBe(true);
    const formulaInput = view.container.querySelector<HTMLInputElement>('.project-xlsx-formula-input');
    expect(formulaInput?.readOnly).toBe(true);
  });

  it('P0-1: double-clicking a formula cell while readCell is pending never clobbers the formula on Enter', async () => {
    const editCalls: Array<Record<string, unknown>> = [];
    let resolveB4Read!: (val: ProjectSpreadsheetCellReadResult) => void;
    const b4ReadPromise = new Promise<ProjectSpreadsheetCellReadResult>((resolve) => {
      resolveB4Read = resolve;
    });
    let b4ReadCount = 0;

    const sheetPayload: ProjectSpreadsheetSheetResult = {
      relPath: 'budget.xlsx',
      name: 'budget.xlsx',
      ext: '.xlsx',
      bytes: 2048,
      sha256: 'sha-v1',
      sheetNames: ['Budget'],
      activeSheetIndex: 0,
      activeSheetName: 'Budget',
      rowCount: 4,
      colCount: 2,
      truncatedRows: false,
      truncatedCols: false,
      rows: [
        [{ v: 'Item' }, { v: 'Amount' }],
        [{ v: 'Q1' }, { v: '100' }],
        [{ v: 'Q2' }, { v: '250' }],
        [{ v: 'Total' }, { v: '350', f: true }],
      ],
      editable: true,
    };

    view = renderWithProviders(
      () => <ProjectSpreadsheetEditor projectId="prj_1" relPath="budget.xlsx" canWrite={true} />,
      {
        language: 'en',
        handlers: {
          'projects.spreadsheet.readSheet': () => sheetPayload,
          'projects.spreadsheet.readCell': (input = {}) => {
            const { row, col } = input as { row: number; col: number };
            if (row === 3 && col === 1) {
              b4ReadCount += 1;
              return b4ReadPromise;
            }
            return {
              relPath: 'budget.xlsx',
              sheetIndex: 0,
              sheetName: 'Budget',
              row,
              col,
              a1: 'A1',
              input: sheetPayload.rows[row]?.[col]?.v ?? '',
              displayText: sheetPayload.rows[row]?.[col]?.v ?? '',
              isFormula: false,
              sha256: 'sha-v1',
              editable: true,
            } satisfies ProjectSpreadsheetCellReadResult;
          },
          'projects.spreadsheet.editCell': (input = {}) => {
            editCalls.push(input as Record<string, unknown>);
            throw new Error('editCell must not be called when formula was not modified');
          },
        },
      },
    );

    await flushUi(5);

    // Double-click formula cell B4 while readCell is still pending
    const cellB4 = view.container.querySelector<HTMLTableCellElement>('td[data-cell-ref="B4"]');
    expect(cellB4).not.toBeNull();
    cellB4!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await flushUi(3);

    const inlineInput = view.container.querySelector<HTMLInputElement>('.project-xlsx-cell-input');
    expect(inlineInput).not.toBeNull();

    // Pressing Enter while readCell is pending MUST be blocked (no overwrite with cached '350')
    inlineInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi(3);
    expect(editCalls.length).toBe(0);

    // Resolve readCell with the real formula -> populates draftInput since user did not type
    resolveB4Read({
      relPath: 'budget.xlsx',
      sheetIndex: 0,
      sheetName: 'Budget',
      row: 3,
      col: 1,
      a1: 'B4',
      input: '=SUM(B2:B3)',
      displayText: '350',
      isFormula: true,
      sha256: 'sha-v1',
      editable: true,
    });
    await flushUi(5);

    expect(inlineInput!.value).toBe('=SUM(B2:B3)');

    // Pressing Enter now commits a no-op (draft === cellRawInput) -> editCell is NOT called
    inlineInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi(4);
    expect(editCalls.length).toBe(0);
    expect(b4ReadCount).toBe(1);

    // Double-clicking the already-loaded B4 preserves '=SUM(B2:B3)' without wiping it to '350'
    const cellB4Again = view.container.querySelector<HTMLTableCellElement>('td[data-cell-ref="B4"]');
    cellB4Again!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await flushUi(3);
    const inlineInputAgain = view.container.querySelector<HTMLInputElement>('.project-xlsx-cell-input');
    expect(inlineInputAgain?.value).toBe('=SUM(B2:B3)');
    expect(b4ReadCount).toBe(1);
  });

  it('P1-4: ignores IME Enter keydown and clears stale grid immediately on file switch', async () => {
    const editCalls: Array<Record<string, unknown>> = [];
    let resolveSecondSheet!: (val: ProjectSpreadsheetSheetResult) => void;
    const secondSheetPromise = new Promise<ProjectSpreadsheetSheetResult>((resolve) => {
      resolveSecondSheet = resolve;
    });

    const firstSheet: ProjectSpreadsheetSheetResult = {
      relPath: 'first.xlsx',
      name: 'first.xlsx',
      ext: '.xlsx',
      bytes: 1024,
      sha256: 'sha-first',
      sheetNames: ['Sheet1'],
      activeSheetIndex: 0,
      activeSheetName: 'Sheet1',
      rowCount: 1,
      colCount: 1,
      truncatedRows: false,
      truncatedCols: false,
      rows: [[{ v: 'Alpha' }]],
      editable: true,
    };

    const [relPath, setRelPath] = createSignal('first.xlsx');
    view = renderWithProviders(
      () => <ProjectSpreadsheetEditor projectId="prj_1" relPath={relPath()} canWrite={true} />,
      {
        language: 'en',
        handlers: {
          'projects.spreadsheet.readSheet': (input = {}) => {
            const p = (input as { relPath?: string }).relPath;
            return p === 'first.xlsx' ? firstSheet : secondSheetPromise;
          },
          'projects.spreadsheet.readCell': () =>
            ({
              relPath: 'first.xlsx',
              sheetIndex: 0,
              sheetName: 'Sheet1',
              row: 0,
              col: 0,
              a1: 'A1',
              input: 'Alpha',
              displayText: 'Alpha',
              isFormula: false,
              sha256: 'sha-first',
              editable: true,
            }) satisfies ProjectSpreadsheetCellReadResult,
          'projects.spreadsheet.editCell': (input = {}) => {
            editCalls.push(input as Record<string, unknown>);
            return {} as ProjectSpreadsheetEditCellResult;
          },
        },
      },
    );

    await flushUi(5);
    expect(view.container.textContent).toContain('Alpha');

    // Enter edit mode on A1 and type, then send IME Enter (isComposing: true / keyCode: 229)
    const formulaInput = view.container.querySelector<HTMLInputElement>('.project-xlsx-formula-input')!;
    formulaInput.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    await flushUi(2);
    formulaInput.value = '中文测试';
    formulaInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(2);

    const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
    formulaInput.dispatchEvent(imeEnter);
    const key229 = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true });
    formulaInput.dispatchEvent(key229);
    await flushUi(3);
    expect(editCalls.length).toBe(0);

    // Switch to second.xlsx while its readSheet is still pending -> stale 'Alpha' clears immediately
    setRelPath('second.xlsx');
    await flushUi(3);
    expect(view.container.textContent).not.toContain('Alpha');

    resolveSecondSheet({
      ...firstSheet,
      relPath: 'second.xlsx',
      name: 'second.xlsx',
      sha256: 'sha-second',
      rows: [[{ v: 'Beta' }]],
    });
    await flushUi(5);
    expect(view.container.textContent).toContain('Beta');
  });

  it('P0-2 & P1-4: enables File History Restore with expectedSha256 for .xlsx and reloads on restore & external FS delta', async () => {
    let sheetReadCount = 0;
    const restoreCalls: Array<Record<string, unknown>> = [];
    const [lastFsDelta, setLastFsDelta] = createSignal<{ seq: number; event: ProjectFsDeltaEvent } | undefined>(
      undefined,
    );

    const project: ProjectRecord = {
      id: 'prj_xlsx',
      version: 1,
      name: 'Finance',
      rootPath: '/tmp/finance',
      extraReadPaths: [],
      immutableDirs: [],
      leadBotId: 'bot_1',
      memberBotIds: [],
      groupChatIds: [],
      flowIds: [],
      scheduleIds: [],
      archived: false,
      lastActivityAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    view = renderWithProviders(
      () => (
        <ProjectFileStage
          project={project}
          selection={{ kind: 'file', relPath: 'budget.xlsx' }}
          canWrite={true}
          isFullWidth={true}
          lastFsDelta={lastFsDelta()}
          onSelectEntry={() => {}}
          onOpenConversation={() => {}}
          onFileMutated={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.read': () => ({
            relPath: 'budget.xlsx',
            name: 'budget.xlsx',
            ext: '.xlsx',
            size: 2048,
            mtimeMs: Date.now(),
            binary: true,
            capability: {
              relPath: 'budget.xlsx',
              tier: 'view_only',
              editable: false,
              aiReadOnly: false,
            },
          }),
          'projects.files.propertiesSummary': () => ({
            properties: [],
            tags: [],
            totalIndexedFiles: 1,
          }),
          'projects.conversations.forFile': () => ({ conversations: [] }),
          'projects.spreadsheet.readSheet': () => {
            sheetReadCount += 1;
            return {
              relPath: 'budget.xlsx',
              name: 'budget.xlsx',
              ext: '.xlsx',
              bytes: 2048,
              sha256: sheetReadCount === 1 ? 'sha-xlsx-live-1' : 'sha-xlsx-restored-2',
              sheetNames: ['Budget'],
              activeSheetIndex: 0,
              activeSheetName: 'Budget',
              rowCount: 1,
              colCount: 1,
              truncatedRows: false,
              truncatedCols: false,
              rows: [[{ v: sheetReadCount === 1 ? 'Edited' : 'Original' }]],
              editable: true,
            } satisfies ProjectSpreadsheetSheetResult;
          },
          'projects.spreadsheet.readCell': () =>
            ({
              relPath: 'budget.xlsx',
              sheetIndex: 0,
              sheetName: 'Budget',
              row: 0,
              col: 0,
              a1: 'A1',
              input: sheetReadCount === 1 ? 'Edited' : 'Original',
              displayText: sheetReadCount === 1 ? 'Edited' : 'Original',
              isFormula: false,
              sha256: 'sha-xlsx-live-1',
              editable: true,
            }) satisfies ProjectSpreadsheetCellReadResult,
          'projects.files.history.list': () => ({
            relPath: 'budget.xlsx',
            entries: [
              {
                id: 'snap-1700000000-abcdef12',
                relPath: 'budget.xlsx',
                sha256: 'sha-xlsx-orig',
                bytes: 2048,
                savedAt: Date.now() - 60_000,
                source: 'desktop',
                summary: 'Budget!A1',
                kind: 'binary',
              },
            ],
          }),
          'projects.files.history.diff': () => ({
            relPath: 'budget.xlsx',
            binary: true,
            currentBytes: 2200,
            snapshot: {
              id: 'snap-1700000000-abcdef12',
              relPath: 'budget.xlsx',
              sha256: 'sha-xlsx-orig',
              bytes: 2048,
              savedAt: Date.now() - 60_000,
              source: 'desktop',
              summary: 'Budget!A1',
              kind: 'binary',
            },
            diff: {
              path: 'budget.xlsx',
              status: 'modified',
              additions: 0,
              deletions: 0,
              beforeSha256: 'sha-xlsx-orig',
              afterSha256: 'sha-xlsx-live-1',
              hunks: [
                {
                  header: '@@ -1,1 +1,1 @@',
                  oldStart: 1,
                  oldLines: 1,
                  newStart: 1,
                  newLines: 1,
                  lines: [{ type: 'context', oldLine: 1, newLine: 1, text: 'Binary snapshot (2048 bytes)' }],
                },
              ],
              unifiedDiff: '@@ -1,1 +1,1 @@\n Binary snapshot (2048 bytes)\n',
            },
          }),
          'projects.files.history.restore': (input = {}) => {
            restoreCalls.push(input as Record<string, unknown>);
            return {
              relPath: 'budget.xlsx',
              sha256: 'sha-xlsx-restored-2',
              bytes: 2048,
              mtimeMs: Date.now(),
              restoredFromSnapshotId: 'snap-1700000000-abcdef12',
            };
          },
        },
      },
    );

    await flushUi(8);
    expect(sheetReadCount).toBe(1);
    expect(view.container.textContent).toContain('Edited');

    // Toolbar tier badge syncs to "Editable" (not contradictory "Read-only preview") when editable .xlsx loads
    const tierMeta = view.container.querySelector('.project-tier-meta');
    expect(tierMeta?.textContent).toContain('Editable');
    expect(tierMeta?.textContent).not.toContain('Read-only preview');

    // Open File History modal via toolbar button
    const historyBtn = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit history"], button[title*="history" i]',
    );
    expect(historyBtn).not.toBeNull();
    historyBtn!.click();
    await flushUi(8);

    // Binary .xlsx snapshot renders calm L2 summary card instead of raw @@ -1,1 +1,1 @@ diff markup
    const binaryCard = document.body.querySelector('.project-history-binary-card');
    expect(binaryCard).not.toBeNull();
    expect(binaryCard?.textContent).toContain('Binary workbook snapshot');
    expect(binaryCard?.textContent).toContain('Budget!A1');
    expect(binaryCard?.textContent).toContain('2.0 KB');
    expect(binaryCard?.textContent).toContain('2.1 KB');
    expect(document.body.textContent).not.toContain('@@ -1,1 +1,1 @@');
    expect(document.body.querySelector('.turn-diff-hunks')).toBeNull();

    // Restore button MUST render and be enabled for editable .xlsx despite capability.tier === 'view_only'
    const restoreBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /restore/i.test(b.textContent ?? ''),
    );
    expect(restoreBtn).toBeDefined();
    expect(restoreBtn?.disabled).toBe(false);

    // Click Restore -> sends expectedSha256 from spreadsheet state and reloads the sheet
    restoreBtn!.click();
    await flushUi(8);

    expect(restoreCalls.length).toBe(1);
    expect(restoreCalls[0]?.expectedSha256).toBe('sha-xlsx-live-1');
    expect(sheetReadCount).toBeGreaterThanOrEqual(2);
    expect(view.container.textContent).toContain('Original');

    // P1-4: External FS delta on budget.xlsx triggers spreadsheet reload automatically
    const countBeforeFs = sheetReadCount;
    setLastFsDelta({
      seq: 1,
      event: {
        projectId: 'prj_xlsx',
        relPaths: ['budget.xlsx'],
        fullRefresh: false,
        manifestChanged: false,
        automationsChanged: false,
        memoryChanged: false,
      },
    });
    await flushUi(8);
    expect(sheetReadCount).toBeGreaterThan(countBeforeFs);
  });

  it('keeps Read-only preview toolbar badge and inline-aligned notice rail for corrupt or locked .xlsx files', async () => {
    const project: ProjectRecord = {
      id: 'prj_readonly_xlsx',
      version: 1,
      name: 'Locked',
      rootPath: '/tmp/locked',
      extraReadPaths: [],
      immutableDirs: ['04-Research'],
      leadBotId: 'bot_1',
      memberBotIds: [],
      groupChatIds: [],
      flowIds: [],
      scheduleIds: [],
      archived: false,
      lastActivityAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    view = renderWithProviders(
      () => (
        <ProjectFileStage
          project={project}
          selection={{ kind: 'file', relPath: '04-Research/corrupt.xlsx' }}
          canWrite={true}
          isFullWidth={true}
          onSelectEntry={() => {}}
          onOpenConversation={() => {}}
          onFileMutated={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.read': () => ({
            relPath: '04-Research/corrupt.xlsx',
            name: 'corrupt.xlsx',
            ext: '.xlsx',
            size: 128,
            mtimeMs: Date.now(),
            binary: true,
            capability: {
              relPath: '04-Research/corrupt.xlsx',
              tier: 'view_only',
              editable: false,
              aiReadOnly: true,
            },
          }),
          'projects.files.propertiesSummary': () => ({
            properties: [],
            tags: [],
            totalIndexedFiles: 1,
          }),
          'projects.conversations.forFile': () => ({ conversations: [] }),
          'projects.spreadsheet.readSheet': () =>
            ({
              relPath: '04-Research/corrupt.xlsx',
              name: 'corrupt.xlsx',
              ext: '.xlsx',
              bytes: 128,
              sha256: 'sha-corrupt',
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
            }) satisfies ProjectSpreadsheetSheetResult,
        },
      },
    );

    await flushUi(8);

    const tierMeta = view.container.querySelector('.project-tier-meta');
    expect(tierMeta?.textContent).toContain('Read-only preview');
    expect(tierMeta?.textContent).not.toContain('Editable');

    const notice = view.container.querySelector('.project-xlsx-notice');
    expect(notice).not.toBeNull();
    expect(notice?.classList.contains('project-xlsx-notice-inline')).toBe(true);
    expect(notice?.textContent).toContain('Unable to open workbook');
  });

  it('starts inline editing on direct printable typing and restores grid focus on commit or cancel', async () => {
    const sheetPayload: ProjectSpreadsheetSheetResult = {
      relPath: 'budget.xlsx',
      name: 'budget.xlsx',
      ext: '.xlsx',
      bytes: 1024,
      sha256: 'sha-direct',
      sheetNames: ['Budget'],
      activeSheetIndex: 0,
      activeSheetName: 'Budget',
      rowCount: 3,
      colCount: 2,
      truncatedRows: false,
      truncatedCols: false,
      rows: [
        [{ v: 'Item' }, { v: 'Amount' }],
        [{ v: 'Q1' }, { v: '100' }],
        [{ v: 'Q2' }, { v: '200' }],
      ],
      editable: true,
    };

    view = renderWithProviders(
      () => <ProjectSpreadsheetEditor projectId="prj_1" relPath="budget.xlsx" canWrite={true} />,
      {
        language: 'en',
        handlers: {
          'projects.spreadsheet.readSheet': () => sheetPayload,
          'projects.spreadsheet.readCell': (input = {}) => ({
            relPath: 'budget.xlsx',
            sheetIndex: 0,
            sheetName: 'Budget',
            row: Number(input.row ?? 0),
            col: Number(input.col ?? 0),
            a1: `B${Number(input.row ?? 0) + 1}`,
            input: Number(input.row) === 1 ? '100' : '200',
            displayText: Number(input.row) === 1 ? '100' : '200',
            isFormula: false,
            sha256: 'sha-direct',
            editable: true,
          }),
          'projects.spreadsheet.editCell': (input = {}) => ({
            relPath: 'budget.xlsx',
            sheetIndex: 0,
            sheetName: 'Budget',
            row: Number(input.row ?? 1),
            col: Number(input.col ?? 1),
            a1: 'B2',
            applied: true,
            input: String(input.input ?? ''),
            displayText: String(input.input ?? ''),
            isFormula: false,
            recalculated: [],
            sha256: 'sha-direct-2',
            bytes: 1024,
          }),
        },
      },
    );
    await flushUi(5);

    const gridWrap = view.container.querySelector<HTMLDivElement>('.project-xlsx-wrap');
    const cellB2 = view.container.querySelector<HTMLTableCellElement>('td[data-cell-ref="B2"]');
    expect(gridWrap).not.toBeNull();
    expect(cellB2).not.toBeNull();

    cellB2!.click();
    await flushUi(4);

    // Direct printable keystroke on selected cell starts inline edit with initial key
    gridWrap!.dispatchEvent(new KeyboardEvent('keydown', { key: '5', bubbles: true }));
    await flushUi(2);
    const inlineInput = view.container.querySelector<HTMLInputElement>('.project-xlsx-cell-input');
    expect(inlineInput).not.toBeNull();
    expect(inlineInput?.value).toBe('5');

    // Commit with Enter restores focus to grid wrapper so ArrowDown moves immediately to B3
    inlineInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi(5);
    expect(document.activeElement).toBe(gridWrap);

    gridWrap!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushUi(2);
    expect(view.container.querySelector('.project-xlsx-ref-badge')?.textContent?.trim()).toBe('B3');
  });
});
