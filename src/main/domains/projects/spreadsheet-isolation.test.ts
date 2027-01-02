import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { HostError } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import {
  editProjectSpreadsheetCell,
  readProjectSpreadsheetCell,
  readProjectSpreadsheetSheet,
} from './spreadsheet-editor';
import {
  createSpreadsheetProcessClient,
  DEFAULT_SPREADSHEET_IDLE_TIMEOUT_MS,
  DEFAULT_SPREADSHEET_REQUEST_TIMEOUT_MS,
  DEFAULT_SPREADSHEET_WORKER_HEAP_MB,
  extractLoaderExecArgv,
  type UtilityProcessChildLike,
  type UtilityProcessModuleLike,
} from './spreadsheet-process-client';

function buildMinimalWorkbook(): Uint8Array {
  const enc = (s: string) => strToU8(s);
  return zipSync({
    '[Content_Types].xml': enc(`<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`),
    '_rels/.rels': enc(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`),
    'xl/workbook.xml': enc(`<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Metrics" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`),
    'xl/_rels/workbook.xml.rels': enc(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`),
    'xl/worksheets/sheet1.xml': enc(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1"><v>10</v></c>
      <c r="B1"><v>25</v></c>
      <c r="C1"><f>A1+B1</f><v>35</v></c>
    </row>
  </sheetData>
</worksheet>`),
  });
}

function makeProject(rootPath: string): ProjectRecord {
  const now = Date.now();
  return {
    id: 'prj_xlsx_iso',
    version: 1,
    name: 'Spreadsheet Isolation Project',
    rootPath,
    extraReadPaths: [],
    immutableDirs: [],
    leadBotId: 'bot_1',
    memberBotIds: [],
    groupChatIds: [],
    flowIds: [],
    scheduleIds: [],
    archived: false,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

describe('Isolated .xlsx WASM Process Client & Fault Recovery', () => {
  it('enforces 192 MiB default heap cap, 30s timeout, 60s idle reclaim constants, and strips --test from loader execArgv', () => {
    assert.equal(DEFAULT_SPREADSHEET_WORKER_HEAP_MB, 192);
    assert.equal(DEFAULT_SPREADSHEET_REQUEST_TIMEOUT_MS, 30_000);
    assert.equal(DEFAULT_SPREADSHEET_IDLE_TIMEOUT_MS, 60_000);
    assert.deepEqual(extractLoaderExecArgv(['--import', 'tsx', '--test', '--inspect=9229']), ['--import', 'tsx']);
    assert.deepEqual(extractLoaderExecArgv(['--import=tsx', '-r', 'source-map-support/register', '--test']), [
      '--import=tsx',
      '-r',
      'source-map-support/register',
    ]);
  });

  it('executes readSheet, readCell, and editCell in an isolated child PID and reclaims idle worker automatically', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-iso-idle-'));
    const client = createSpreadsheetProcessClient({ idleTimeoutMs: 90 });
    try {
      mkdirSync(tmp, { recursive: true });
      const project = makeProject(tmp);
      const relPath = 'metrics.xlsx';
      writeFileSync(join(tmp, relPath), buildMinimalWorkbook());

      assert.equal(client.getActiveWorkerPid(), undefined);

      const sheet = await readProjectSpreadsheetSheet(project, {
        relPath,
        isOwner: true,
        canWrite: true,
        workerClient: client,
      });
      const firstPid = client.getActiveWorkerPid();
      assert.equal(typeof firstPid, 'number');
      assert.notEqual(firstPid, process.pid);
      assert.equal(client.getActiveTransportKind(), 'childProcess');
      assert.equal(sheet.rows[0]?.[2]?.v, '35');

      const cell = await readProjectSpreadsheetCell(project, {
        relPath,
        sheetIndex: 0,
        row: 0,
        col: 2,
        isOwner: true,
        canWrite: true,
        workerClient: client,
      });
      assert.equal(client.getActiveWorkerPid(), firstPid);
      assert.equal(cell.input, '=A1+B1');

      const edited = await editProjectSpreadsheetCell(project, {
        relPath,
        sheetIndex: 0,
        row: 0,
        col: 0,
        input: '100',
        expectedSha256: sheet.sha256,
        isOwner: true,
        canWrite: true,
        workerClient: client,
      });
      assert.equal(edited.applied, true);
      assert.equal(edited.recalculated[0]?.a1, 'C1');
      assert.equal(edited.recalculated[0]?.displayText, '125');

      // real-wait: exercises OS child_process idle timer auto-reclaim
      await new Promise((resolve) => setTimeout(resolve, 160));
      assert.equal(client.getActiveWorkerPid(), undefined);

      // Next operation transparently spawns a fresh worker process.
      const reopened = await readProjectSpreadsheetSheet(project, {
        relPath,
        isOwner: true,
        canWrite: true,
        workerClient: client,
      });
      assert.equal(reopened.rows[0]?.[2]?.v, '125');
      const secondPid = client.getActiveWorkerPid();
      assert.equal(typeof secondPid, 'number');
      assert.notEqual(secondPid, firstPid);
    } finally {
      client.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('isolates abrupt worker crash and real V8 heap OOM with HostError(FILE_TOO_LARGE) while queued sibling requests succeed', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-iso-oom-'));
    // Use 48 MiB heap cap in test so real V8 heap OOM triggers in < 500ms while verifying isolation.
    const client = createSpreadsheetProcessClient({
      maxOldSpaceSizeMb: 48,
      allowTestFaults: true,
    });
    try {
      const project = makeProject(tmp);
      const relPath = 'healthy.xlsx';
      writeFileSync(join(tmp, relPath), buildMinimalWorkbook());

      // 1. Abrupt worker crash (exit 137) rejects cleanly as HostError('FILE_TOO_LARGE').
      await assert.rejects(
        () => client.request({ op: '__simulateFault', fault: 'exit_crash' }),
        (err: unknown) => {
          assert.ok(err instanceof HostError);
          assert.equal(err.code, 'FILE_TOO_LARGE');
          assert.equal(err.details?.reason, 'Spreadsheet engine exceeded memory limits.');
          return true;
        },
      );

      // 2. Real V8 heap exhaustion inside child process concurrently queued ahead of a healthy workbook read.
      const oomPromise = client.request({ op: '__simulateFault', fault: 'oom' });
      const siblingReadPromise = readProjectSpreadsheetSheet(project, {
        relPath,
        isOwner: true,
        canWrite: true,
        workerClient: client,
      });

      await assert.rejects(oomPromise, (err: unknown) => {
        assert.ok(err instanceof HostError);
        assert.equal(err.code, 'FILE_TOO_LARGE');
        assert.equal(err.details?.reason, 'Spreadsheet engine exceeded memory limits.');
        return true;
      });

      // Main process and queued sibling request survive completely unaffected on a fresh worker!
      const healthySheet = await siblingReadPromise;
      assert.equal(healthySheet.activeSheetName, 'Metrics');
      assert.equal(healthySheet.rows[0]?.[2]?.v, '35');
    } finally {
      client.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('kills hung worker on per-request timeout and rejects with HostError(SPREADSHEET_TIMEOUT)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-iso-timeout-'));
    const client = createSpreadsheetProcessClient({
      requestTimeoutMs: 600,
      allowTestFaults: true,
    });
    try {
      const project = makeProject(tmp);
      const relPath = 'after-timeout.xlsx';
      writeFileSync(join(tmp, relPath), buildMinimalWorkbook());

      await assert.rejects(
        () => client.request({ op: '__simulateFault', fault: 'hang' }),
        (err: unknown) => {
          assert.ok(err instanceof HostError);
          assert.equal(err.code, 'SPREADSHEET_TIMEOUT');
          return true;
        },
      );

      // Subsequent read spawns a fresh worker and completes cleanly.
      const sheet = await readProjectSpreadsheetSheet(project, {
        relPath,
        isOwner: true,
        canWrite: true,
        workerClient: client,
      });
      assert.equal(sheet.rows[0]?.[0]?.v, '10');
    } finally {
      client.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports Electron utilityProcess.fork transport with 192 MiB execArgv when ready', async () => {
    const forkCalls: Array<{ modulePath: string; execArgv?: string[]; serviceName?: string }> = [];
    const mockUtilityProcess: UtilityProcessModuleLike = {
      fork(modulePath, _args, options) {
        forkCalls.push({
          modulePath,
          execArgv: options?.execArgv,
          serviceName: options?.serviceName,
        });
        const emitter = new EventEmitter();
        let killed = false;
        const child: UtilityProcessChildLike = {
          get pid() {
            return killed ? undefined : 94_321;
          },
          postMessage(raw) {
            const req = raw as { id: string; op: string };
            setImmediate(() => {
              if (!killed && req.op === 'readSheet') {
                emitter.emit('message', {
                  id: req.id,
                  op: 'readSheet',
                  result: {
                    status: 'ok',
                    sheetNames: ['Sheet1'],
                    activeSheetIndex: 0,
                    activeSheetName: 'Sheet1',
                    rowCount: 1,
                    colCount: 1,
                    truncatedRows: false,
                    truncatedCols: false,
                    rows: [[{ v: '42' }]],
                  },
                });
              }
            });
          },
          on(event: 'message' | 'exit', listener: ((message: unknown) => void) | ((code: number) => void)) {
            emitter.on(event, listener as (...args: unknown[]) => void);
            return child;
          },
          kill() {
            killed = true;
            emitter.emit('exit', 0);
            return true;
          },
        };
        return child;
      },
    };

    const client = createSpreadsheetProcessClient({
      workerPath: '/app/out/main/spreadsheet-worker.cjs',
      utilityProcess: mockUtilityProcess,
      isUtilityProcessReady: () => true,
    });
    try {
      const res = await client.request({
        op: 'readSheet',
        bytes: new Uint8Array([1, 2, 3]),
        params: {
          requestedMaxRows: 20,
          requestedMaxCols: 8,
          maxWindowCells: 200,
          rowOffset: 0,
          colOffset: 0,
          editable: true,
        },
      });
      assert.equal(client.getActiveTransportKind(), 'utilityProcess');
      assert.equal(client.getActiveWorkerPid(), 94_321);
      assert.equal(forkCalls.length, 1);
      assert.deepEqual(forkCalls[0]?.execArgv, ['--max-old-space-size=192']);
      assert.equal(forkCalls[0]?.serviceName, 'TideHand Spreadsheet Engine');
      assert.equal(res.result.status, 'ok');
    } finally {
      client.shutdown();
    }
  });

  it('ignores delayed exit events from a previously timed-out worker so a newly spawned worker activeCall is never killed', async () => {
    const delayedExitCallbacks: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
    let spawnCount = 0;

    const client = createSpreadsheetProcessClient({
      requestTimeoutMs: 40,
      spawnTransport({ onMessage, onExit }) {
        spawnCount += 1;
        const workerIdx = spawnCount;
        return {
          pid: 80_000 + workerIdx,
          kind: 'childProcess',
          send(req) {
            if (workerIdx === 1) {
              // Worker 1 hangs and delays its OS exit notification until after Worker 2 is active.
              return;
            }
            // Worker 2 waits slightly until Worker 1's delayed exit fires mid-flight, then succeeds.
            setTimeout(() => {
              onMessage({
                id: req.id,
                op: 'readSheet',
                result: {
                  status: 'ok',
                  sheetNames: ['Sheet1'],
                  activeSheetIndex: 0,
                  activeSheetName: 'Sheet1',
                  rowCount: 1,
                  colCount: 1,
                  truncatedRows: false,
                  truncatedCols: false,
                  rows: [[{ v: 'healthy-worker-2' }]],
                },
              });
            }, 25);
          },
          kill() {
            // Defer exit notification instead of firing synchronously.
            delayedExitCallbacks.push(onExit);
          },
          ref() {},
          unref() {},
        };
      },
    });

    try {
      const dummyRead = {
        op: 'readSheet' as const,
        bytes: new Uint8Array([1]),
        params: {
          requestedMaxRows: 10,
          requestedMaxCols: 5,
          maxWindowCells: 50,
          rowOffset: 0,
          colOffset: 0,
          editable: true,
        },
      };

      await assert.rejects(
        () => client.request(dummyRead),
        (err: unknown) => err instanceof HostError && err.code === 'SPREADSHEET_TIMEOUT',
      );
      assert.equal(delayedExitCallbacks.length, 1);

      const secondReqPromise = client.request(dummyRead);
      // real-wait: allows Worker 2 request timer to arm before firing Worker 1 delayed exit
      await new Promise((resolve) => setTimeout(resolve, 5));
      delayedExitCallbacks[0]!(137, 'SIGKILL');

      const secondRes = await secondReqPromise;
      assert.equal(secondRes.result.status, 'ok');
      if (secondRes.result.status === 'ok') {
        assert.equal(secondRes.result.rows[0]?.[0]?.v, 'healthy-worker-2');
      }
      assert.equal(spawnCount, 2);
    } finally {
      client.shutdown();
    }
  });

  it('executes compiled out/main/spreadsheet-worker.cjs and out/server/spreadsheet-worker.cjs bundles when present', async () => {
    const repoRoot = resolve(import.meta.dirname, '../../../..');
    const candidates = [
      resolve(repoRoot, 'out/main/spreadsheet-worker.cjs'),
      resolve(repoRoot, 'out/server/spreadsheet-worker.cjs'),
    ].filter((p) => existsSync(p));

    for (const workerPath of candidates) {
      const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-cjs-bundle-'));
      const client = createSpreadsheetProcessClient({ workerPath });
      try {
        const project = makeProject(tmp);
        const relPath = 'compiled.xlsx';
        writeFileSync(join(tmp, relPath), buildMinimalWorkbook());
        const sheet = await readProjectSpreadsheetSheet(project, {
          relPath,
          isOwner: true,
          canWrite: true,
          workerClient: client,
        });
        assert.equal(sheet.rows[0]?.[2]?.v, '35');
      } finally {
        client.shutdown();
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });
});
